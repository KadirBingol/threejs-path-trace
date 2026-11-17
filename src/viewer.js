import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { HDRLoader } from 'three/addons/loaders/HDRLoader.js';
import { EXRLoader } from 'three/addons/loaders/EXRLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
	EffectComposer, RenderPass, EffectPass, BloomEffect, ToneMappingEffect,
	ToneMappingMode, SMAAEffect, SMAAPreset, VignetteEffect,
} from 'postprocessing';
import { N8AOPostPass } from 'n8ao';
import { WebGLPathTracer, PhysicalCamera, GradientEquirectTexture } from 'three-gpu-pathtracer';
import { AIDenoiser } from './denoiser.js';
import { LiveDenoiser } from './liveDenoiser.js';

export const HDRIS = [
	{ id: 'studio_small_09', name: 'Studio' },
	{ id: 'brown_photostudio_02', name: 'Photo studio' },
	{ id: 'photo_studio_loft_hall', name: 'Loft' },
	{ id: 'christmas_photo_studio_07', name: 'Warm studio' },
	{ id: 'empty_warehouse_01', name: 'Warehouse' },
	{ id: 'venice_sunset', name: 'Sunset' },
	{ id: 'kloofendal_48d_partly_cloudy_puresky', name: 'Clear sky' },
	{ id: 'industrial_sunset_puresky', name: 'Dusk sky' },
	{ id: 'rural_asphalt_road', name: 'Country road' },
	{ id: 'canary_wharf', name: 'City' },
	{ id: 'room', name: 'Neutral room', builtin: true },
];

export const hdriUrl = ( id, res = '2k' ) => `https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/${ res }/${ id }_${ res }.hdr`;
export const hdriThumb = id => `https://cdn.polyhaven.com/asset_img/thumbs/${ id }.png?width=192&height=96`;

const TONE_MAPPING = {
	agx: { pp: ToneMappingMode.AGX, three: THREE.AgXToneMapping },
	aces: { pp: ToneMappingMode.ACES_FILMIC, three: THREE.ACESFilmicToneMapping },
	neutral: { pp: ToneMappingMode.NEUTRAL, three: THREE.NeutralToneMapping },
	linear: { pp: ToneMappingMode.LINEAR, three: THREE.LinearToneMapping },
};

export const RENDER_MODES = [ 'pbr', 'pathtracing' ];

// The camera counts as moving until it has been still for this long. While it moves, every frame
// is a single path traced sample at reduced resolution, denoised live.
const MOTION_SETTLE_MS = 120;
// Frame time the reduced motion resolution aims for, and its bounds (fraction of full resolution).
const MOTION_FRAME_MS = 33;
const MOTION_SCALE_MIN = 0.25;
const MOTION_SCALE_MAX = 1;
// The first AI denoise runs at this sample count; with albedo and normal guides it is already clean.
const FIRST_AI_DENOISE = 16;

export const DEFAULTS = {
	// lighting
	hdri: 'studio_small_09',
	envIntensity: 1,
	envRotation: 0,
	exposure: 0,
	keyLight: false,
	keyIntensity: 2,
	keyAzimuth: 45,
	keyElevation: 55,
	// scene
	background: 'environment', // environment | gradient | color
	backgroundBlur: 0.35,
	gradientTop: '#3b3f46',
	gradientBottom: '#0e0f11',
	backgroundColor: '#1b1c1f',
	floor: true,
	floorColor: '#8a8a8a',
	fov: 35,
	dof: false,
	aperture: 0.04,
	autoRotate: false,
	// render
	pathTracing: true,
	maxSamples: 1024,
	bounces: 8,
	liveDenoise: true,
	aiDenoise: true,
	denoiseEvery: 64,
	resolution: 1,
	toneMapping: 'neutral',
	ao: true,
	aoIntensity: 2.5,
	bloom: true,
	bloomIntensity: 0.6,
	vignette: true,
	// inspect
	viewMode: 'final', // final | clay | normals | wireframe
};

function radialAlphaTexture() {

	const size = 256;
	const canvas = document.createElement( 'canvas' );
	canvas.width = canvas.height = size;
	const ctx = canvas.getContext( '2d' );
	const g = ctx.createRadialGradient( size / 2, size / 2, 0, size / 2, size / 2, size / 2 );
	g.addColorStop( 0, '#fff' );
	g.addColorStop( 0.35, '#fff' );
	g.addColorStop( 1, '#000' );
	ctx.fillStyle = g;
	ctx.fillRect( 0, 0, size, size );
	const tex = new THREE.CanvasTexture( canvas );
	tex.colorSpace = THREE.NoColorSpace;
	return tex;

}

function disposeObject( root ) {

	root.traverse( o => {

		if ( o.geometry ) o.geometry.dispose();
		const mats = Array.isArray( o.material ) ? o.material : o.material ? [ o.material ] : [];
		for ( const m of mats ) {

			for ( const v of Object.values( m ) ) if ( v && v.isTexture ) v.dispose();
			m.dispose();

		}

	} );

}

// KHR_mesh_quantization (and Draco) leave attributes as normalized Int16/Int8 arrays. The rasterizer
// handles those, but the path tracer's scene merge copies the raw integers into float buffers, which
// blows quantized meshes up by ~32767x. Expand everything except skin indices to plain floats.
function dequantize( geometry ) {

	const expand = attr => {

		if ( attr.array instanceof Float32Array && ! attr.normalized ) return attr;
		const { count, itemSize } = attr;
		const array = new Float32Array( count * itemSize );
		for ( let i = 0; i < count; i ++ ) {

			for ( let c = 0; c < itemSize; c ++ ) array[ i * itemSize + c ] = attr.getComponent( i, c );

		}

		return new THREE.BufferAttribute( array, itemSize );

	};

	for ( const [ name, attr ] of Object.entries( geometry.attributes ) ) {

		if ( name !== 'skinIndex' ) geometry.setAttribute( name, expand( attr ) );

	}

	for ( const name in geometry.morphAttributes ) {

		geometry.morphAttributes[ name ] = geometry.morphAttributes[ name ].map( expand );

	}

}

// Non-PBR materials (Phong/Lambert from FBX, OBJ, DAE...) are converted so that both
// the rasterizer and the path tracer shade everything with the same physical model.
function toStandard( m ) {

	if ( m.isMeshStandardMaterial || m.isShaderMaterial || m.isPointsMaterial || m.isLineBasicMaterial ) return m;
	const shininess = m.shininess ?? 30;
	const s = new THREE.MeshStandardMaterial( {
		name: m.name,
		color: m.color ? m.color.clone() : 0xffffff,
		map: m.map ?? null,
		normalMap: m.normalMap ?? null,
		bumpMap: m.bumpMap ?? null,
		bumpScale: m.bumpScale ?? 1,
		aoMap: m.aoMap ?? null,
		alphaMap: m.alphaMap ?? null,
		emissive: m.emissive ? m.emissive.clone() : 0x000000,
		emissiveMap: m.emissiveMap ?? null,
		emissiveIntensity: m.emissiveIntensity ?? 1,
		roughness: m.isMeshBasicMaterial ? 1 : Math.sqrt( 2 / ( shininess + 2 ) ),
		metalness: 0,
		opacity: m.opacity,
		transparent: m.transparent,
		alphaTest: m.alphaTest,
		side: m.side,
		vertexColors: m.vertexColors,
		flatShading: m.flatShading ?? false,
	} );
	m.dispose();
	return s;

}

const _motionSize = new THREE.Vector2();
const _tmpCenter = new THREE.Vector3();

export class Viewer extends EventTarget {

	constructor( container ) {

		super();
		this.container = container;
		this.settings = { ...DEFAULTS };
		this.model = null;
		this.modelInfo = null;
		this.mixer = null;
		this.clips = [];
		this.action = null;
		this.animPlaying = false;
		this._envToken = 0;
		this._envCache = new Map();
		this._ptReady = false;
		this._ptActive = false;
		this._captureQueue = [];
		this._focusAnim = null;
		this._timer = new THREE.Timer();

		const renderer = this.renderer = new THREE.WebGLRenderer( {
			antialias: false,
			stencil: false,
			powerPreference: 'high-performance',
		} );
		renderer.setPixelRatio( Math.min( window.devicePixelRatio, 2 ) );
		renderer.outputColorSpace = THREE.SRGBColorSpace;
		renderer.toneMapping = THREE.NoToneMapping;
		renderer.shadowMap.enabled = true;
		renderer.shadowMap.type = THREE.PCFShadowMap;
		container.appendChild( renderer.domElement );

		const scene = this.scene = new THREE.Scene();
		const camera = this.camera = new PhysicalCamera( this.settings.fov, 1, 0.01, 100 );
		camera.apertureBlades = 6;
		camera.bokehSize = 0;
		camera.position.set( 2, 1.4, 3 );

		const controls = this.controls = new OrbitControls( camera, renderer.domElement );
		controls.enableDamping = true;
		controls.dampingFactor = 0.08;
		controls.screenSpacePanning = true;
		controls.autoRotateSpeed = 1.2;
		controls.target.set( 0, 0.5, 0 );
		controls.addEventListener( 'change', () => this._onCameraChange() );
		controls.addEventListener( 'start', () => this.dispatchEvent( new Event( 'interact' ) ) );

		this.modelRoot = new THREE.Group();
		scene.add( this.modelRoot );

		// floor: a soft-edged physical surface that both renderers light and shadow identically
		this.floor = new THREE.Mesh(
			new THREE.CircleGeometry( 1, 96 ).rotateX( - Math.PI / 2 ),
			new THREE.MeshStandardMaterial( {
				color: this.settings.floorColor,
				roughness: 0.9,
				metalness: 0,
				alphaMap: radialAlphaTexture(),
				transparent: true,
			} ),
		);
		this.floor.scale.setScalar( 5 );
		this.floor.receiveShadow = true;
		this.floor.userData.auxNormal = new THREE.Vector3( 0, 1, 0 ); // flat, faded normal for the AI denoiser
		this.floor.renderOrder = - 1;
		scene.add( this.floor );

		const key = this.keyLight = new THREE.DirectionalLight( 0xffffff, 2 );
		key.castShadow = true;
		key.shadow.mapSize.set( 2048, 2048 );
		key.shadow.bias = - 0.0002;
		key.shadow.normalBias = 0.01;
		key.shadow.radius = 4;
		Object.assign( key.shadow.camera, { left: - 1.6, right: 1.6, top: 1.6, bottom: - 1.6, near: 0.1, far: 12 } );
		key.target.position.set( 0, 0.5, 0 );
		scene.add( key.target );

		this.gradientTexture = new GradientEquirectTexture( 128 );
		this.gradientTexture.exponent = 1.2;

		this.overrides = {
			clay: new THREE.MeshStandardMaterial( { color: 0xc8c4be, roughness: 0.55, metalness: 0 } ),
			normals: new THREE.MeshNormalMaterial(),
			wireframe: new THREE.MeshBasicMaterial( { color: 0x9fd3ff, wireframe: true } ),
		};

		this._initComposer();
		this._initPathTracer();
		this.applySettings();

		this._resizeObserver = new ResizeObserver( () => this._resize() );
		this._resizeObserver.observe( container );
		this._resize();

		renderer.domElement.addEventListener( 'dblclick', e => this._onDoubleClick( e ) );
		renderer.setAnimationLoop( () => this._tick() );

	}

	// ---------------------------------------------------------------- setup

	_initComposer() {

		const { renderer, scene, camera } = this;
		const composer = this.composer = new EffectComposer( renderer, { frameBufferType: THREE.HalfFloatType } );
		composer.addPass( new RenderPass( scene, camera ) );

		const ao = this.aoPass = new N8AOPostPass( scene, camera, 1, 1 );
		ao.configuration.aoRadius = 0.25;
		ao.configuration.distanceFalloff = 0.6;
		ao.configuration.gammaCorrection = false;
		ao.configuration.aoSamples = 16;
		ao.configuration.denoiseSamples = 8;
		ao.configuration.denoiseRadius = 12;
		ao.setQualityMode?.( 'High' );
		composer.addPass( ao );

		this.bloom = new BloomEffect( { mipmapBlur: true, luminanceThreshold: 1.0, luminanceSmoothing: 0.2, intensity: 0.6, radius: 0.7 } );
		this.toneMappingEffect = new ToneMappingEffect( { mode: ToneMappingMode.NEUTRAL } );
		this.vignette = new VignetteEffect( { offset: 0.3, darkness: 0.45 } );
		this.gradePass = new EffectPass( camera, this.bloom, this.toneMappingEffect, this.vignette );
		composer.addPass( this.gradePass );
		composer.addPass( new EffectPass( camera, new SMAAEffect( { preset: SMAAPreset.ULTRA } ) ) );

	}

	_initPathTracer() {

		const pt = this.pathTracer = new WebGLPathTracer( this.renderer );
		// show the path tracer from its very first sample: the live denoiser makes it presentable
		pt.renderDelay = 0;
		pt.minSamples = 1;
		pt.fadeDuration = 0;
		pt.stableNoise = true;
		pt.filterGlossyFactor = 0.5;
		pt.multipleImportanceSampling = true;
		pt.transmissiveBounces = 12;
		pt.tiles.set( 2, 2 );
		pt.rasterizeSceneCallback = () => this.composer.render( this._delta );
		pt.renderToCanvasCallback = ( target, renderer, quad ) => this._present( target, pt.samples, quad, this.liveDenoiser );

		this.aiDenoiser = new AIDenoiser( this.renderer );
		this.liveDenoiser = new LiveDenoiser( this.renderer );
		// a second instance for the reduced motion resolution, so switching never reallocates
		this.motionDenoiser = new LiveDenoiser( this.renderer );
		this._cameraChangedAt = - Infinity;
		this._motionScale = 0.5;
		this._motionFrameMs = MOTION_FRAME_MS;

	}

	// ---------------------------------------------------------------- settings

	set( patch ) {

		Object.assign( this.settings, patch );
		this.applySettings( patch );

	}

	/**
	 * 'pbr'         – real-time physically based rasterizer only.
	 * 'pathtracing' – live denoised path tracing at reduced resolution while the camera moves,
	 *                 progressive full-resolution path tracing once it is still.
	 */
	setRenderMode( mode ) {

		if ( ! RENDER_MODES.includes( mode ) ) throw new Error( `Unknown render mode "${ mode }". Use one of: ${ RENDER_MODES.join( ', ' ) }` );
		this.set( { pathTracing: mode === 'pathtracing' } );

	}

	toggleRenderMode() {

		this.setRenderMode( this.renderMode === 'pbr' ? 'pathtracing' : 'pbr' );

	}

	get renderMode() {

		return this.settings.pathTracing ? 'pathtracing' : 'pbr';

	}

	applySettings( patch = this.settings ) {

		const s = this.settings;
		const has = k => k in patch;

		if ( has( 'hdri' ) && s.hdri !== this._loadedHdri ) this.setEnvironment( s.hdri );

		const lightingKeys = [ 'envIntensity', 'envRotation', 'exposure', 'background', 'backgroundBlur', 'gradientTop', 'gradientBottom', 'backgroundColor' ];
		if ( lightingKeys.some( has ) ) this._applyEnvironment();

		if ( [ 'keyLight', 'keyIntensity', 'keyAzimuth', 'keyElevation', 'exposure' ].some( has ) ) this._applyKeyLight();

		if ( has( 'floorColor' ) ) {

			this.floor.material.color.set( s.floorColor );
			if ( this._ptReady ) this.pathTracer.updateMaterials();

		}

		if ( has( 'floor' ) || has( 'viewMode' ) ) this.floor.visible = s.floor && s.viewMode === 'final';
		if ( has( 'floor' ) && this.model && patch !== s ) this._rebuildPathTracerScene();

		if ( has( 'fov' ) ) {

			this.camera.fov = s.fov;
			this.camera.updateProjectionMatrix();
			this._onCameraChange();

		}

		if ( has( 'dof' ) || has( 'aperture' ) ) {

			this.camera.bokehSize = s.dof ? s.aperture : 0;
			this._onCameraChange();

		}

		if ( has( 'autoRotate' ) ) this.controls.autoRotate = s.autoRotate;

		if ( has( 'bounces' ) ) this.pathTracer.bounces = s.bounces;
		if ( has( 'aiDenoise' ) || has( 'denoiseEvery' ) ) this.aiDenoiser.reset();

		if ( has( 'maxSamples' ) ) this.pathTracer.pausePathTracing = false;

		if ( has( 'resolution' ) ) this._resize();

		if ( has( 'toneMapping' ) ) this.toneMappingEffect.mode = TONE_MAPPING[ s.toneMapping ].pp;
		if ( has( 'ao' ) ) this.aoPass.enabled = s.ao;
		if ( has( 'aoIntensity' ) ) this.aoPass.configuration.intensity = s.aoIntensity;
		if ( has( 'bloom' ) || has( 'bloomIntensity' ) ) this.bloom.intensity = s.bloom ? s.bloomIntensity : 0;
		if ( has( 'vignette' ) ) this.vignette.blendMode.opacity.value = s.vignette ? 1 : 0;

		if ( has( 'viewMode' ) ) {

			this.scene.overrideMaterial = s.viewMode === 'final' ? null : this.overrides[ s.viewMode ];

		}

		if ( has( 'pathTracing' ) ) {

			this.pathTracer.reset();
			if ( s.pathTracing && this._ptDirty ) this._rebuildPathTracerScene();
			this.dispatchEvent( new CustomEvent( 'rendermode', { detail: { mode: this.renderMode } } ) );

		}

	}

	// ---------------------------------------------------------------- environment

	async setEnvironment( id ) {

		const token = ++ this._envToken;
		this._loadedHdri = id;
		let texture = this._envCache.get( id );

		if ( ! texture ) {

			this.dispatchEvent( new CustomEvent( 'envloading', { detail: { id } } ) );
			try {

				if ( id === 'room' ) {

					texture = this._makeRoomEnvironment();

				} else {

					texture = await new HDRLoader().setDataType( THREE.HalfFloatType ).loadAsync( hdriUrl( id ) );
					texture.mapping = THREE.EquirectangularReflectionMapping;

				}

			} catch ( err ) {

				console.error( err );
				this.dispatchEvent( new CustomEvent( 'error', { detail: { message: `Could not load environment “${ id }”. Falling back to the built-in studio.` } } ) );
				if ( id !== 'room' ) return this.setEnvironment( 'room' );
				return;

			}

			this._envCache.set( id, texture );

		}

		if ( token !== this._envToken ) return;
		this.envTexture = texture;
		this._applyEnvironment();
		this.dispatchEvent( new CustomEvent( 'envloaded', { detail: { id } } ) );

	}

	async loadEnvironmentFile( file ) {

		const url = URL.createObjectURL( file );
		const isExr = /\.exr$/i.test( file.name );
		const token = ++ this._envToken;
		this.dispatchEvent( new CustomEvent( 'envloading', { detail: { id: file.name } } ) );
		try {

			const loader = isExr ? new EXRLoader() : new HDRLoader();
			const texture = await loader.setDataType( THREE.HalfFloatType ).loadAsync( url );
			texture.mapping = THREE.EquirectangularReflectionMapping;
			if ( token !== this._envToken ) return;
			const id = 'custom:' + file.name;
			this._envCache.set( id, texture );
			this._loadedHdri = this.settings.hdri = id;
			this.envTexture = texture;
			this._applyEnvironment();
			this.dispatchEvent( new CustomEvent( 'envloaded', { detail: { id } } ) );

		} catch ( err ) {

			console.error( err );
			this.dispatchEvent( new CustomEvent( 'error', { detail: { message: `Could not read ${ file.name } as an HDR/EXR environment.` } } ) );

		} finally {

			URL.revokeObjectURL( url );

		}

	}

	_makeRoomEnvironment() {

		const target = new THREE.WebGLCubeRenderTarget( 512, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter } );
		const cubeCamera = new THREE.CubeCamera( 0.05, 50, target );
		const room = new RoomEnvironment();
		cubeCamera.update( this.renderer, room );
		room.dispose?.();
		return target.texture;

	}

	_applyEnvironment() {

		const { scene, settings: s } = this;
		const ev = 2 ** s.exposure;
		const rot = THREE.MathUtils.degToRad( s.envRotation );

		scene.environment = this.envTexture ?? null;
		scene.environmentIntensity = s.envIntensity * ev;
		scene.environmentRotation.set( 0, rot, 0 );
		scene.backgroundRotation.set( 0, rot, 0 );

		if ( s.background === 'environment' && this.envTexture ) {

			scene.background = this.envTexture;
			scene.backgroundBlurriness = s.backgroundBlur;
			scene.backgroundIntensity = s.envIntensity * ev;

		} else {

			const g = this.gradientTexture;
			const top = s.background === 'gradient' ? s.gradientTop : s.backgroundColor;
			const bottom = s.background === 'gradient' ? s.gradientBottom : s.backgroundColor;
			g.topColor.set( top );
			g.bottomColor.set( bottom );
			g.update();
			scene.background = g;
			scene.backgroundBlurriness = 0;
			scene.backgroundIntensity = 1;

		}

		if ( this._ptReady ) this.pathTracer.updateEnvironment();

	}

	_applyKeyLight() {

		const s = this.settings;
		const key = this.keyLight;
		const az = THREE.MathUtils.degToRad( s.keyAzimuth );
		const el = THREE.MathUtils.degToRad( s.keyElevation );
		key.position.set( Math.cos( el ) * Math.sin( az ), Math.sin( el ), Math.cos( el ) * Math.cos( az ) ).multiplyScalar( 6 ).add( key.target.position );
		key.intensity = s.keyIntensity * 2 ** s.exposure;
		if ( s.keyLight && ! key.parent ) this.scene.add( key );
		if ( ! s.keyLight && key.parent ) this.scene.remove( key );
		key.updateMatrixWorld();
		if ( this._ptReady ) this.pathTracer.updateLights();

	}

	// ---------------------------------------------------------------- model

	async setModel( object, { animations = [], name = 'Model', format = '' } = {} ) {

		this.clearModel();

		object.updateMatrixWorld( true );
		const textures = new Set();
		const materials = new Set();
		let triangles = 0, vertices = 0, meshes = 0;

		object.traverse( o => {

			if ( o.isMesh ) {

				meshes ++;
				o.castShadow = o.receiveShadow = true;
				const g = o.geometry;
				dequantize( g );
				if ( ! g.attributes.normal && g.attributes.position ) g.computeVertexNormals();
				if ( Array.isArray( o.material ) ) o.material = o.material.map( toStandard );
				else o.material = toStandard( o.material );
				const pos = g.attributes.position;
				vertices += pos ? pos.count : 0;
				triangles += g.index ? g.index.count / 3 : ( pos ? pos.count / 3 : 0 );

			}

			if ( o.isPoints && o.geometry.attributes.position ) vertices += o.geometry.attributes.position.count;

			const mats = Array.isArray( o.material ) ? o.material : o.material ? [ o.material ] : [];
			for ( const m of mats ) {

				materials.add( m );
				for ( const v of Object.values( m ) ) {

					if ( ! v || ! v.isTexture ) continue;
					textures.add( v );
					v.anisotropy = this.renderer.capabilities.getMaxAnisotropy();

				}

			}

		} );

		// normalise: bounding sphere radius 1, centred on X/Z, resting on the floor
		const box = new THREE.Box3().setFromObject( object, true );
		if ( box.isEmpty() ) box.set( new THREE.Vector3( - 1, - 1, - 1 ), new THREE.Vector3( 1, 1, 1 ) );
		const sphere = box.getBoundingSphere( new THREE.Sphere() );
		const scale = 1 / ( sphere.radius || 1 );
		const center = box.getCenter( new THREE.Vector3() );
		const wrapper = new THREE.Group();
		wrapper.name = 'normalized';
		wrapper.add( object );
		wrapper.scale.setScalar( scale );
		wrapper.position.set( - center.x * scale, - box.min.y * scale, - center.z * scale );
		this.modelRoot.add( wrapper );
		this.model = wrapper;
		wrapper.updateMatrixWorld( true );

		const height = ( box.max.y - box.min.y ) * scale;
		this.modelHeight = height;
		this.floor.position.y = - 0.001;
		this.keyLight.target.position.set( 0, height / 2, 0 );
		this._applyKeyLight();

		this.modelInfo = {
			name, format,
			triangles: Math.round( triangles ), vertices, meshes,
			materials: materials.size, textures: textures.size,
			animations: animations.length,
			size: box.getSize( new THREE.Vector3() ),
		};

		this.clips = animations;
		if ( animations.length ) {

			this.mixer = new THREE.AnimationMixer( object );
			this.playClip( 0 );

		}

		this.frame();
		this.dispatchEvent( new CustomEvent( 'model', { detail: this.modelInfo } ) );

		// the path tracer can pack textures at higher resolution when there are few of them
		const ts = textures.size <= 12 ? 2048 : 1024;
		this.pathTracer.textureSize.set( ts, ts );
		await this._rebuildPathTracerScene();

	}

	clearModel() {

		this._ptReady = false;
		if ( this.mixer ) {

			this.mixer.stopAllAction();
			this.mixer = null;

		}

		this.clips = [];
		this.action = null;
		this.animPlaying = false;
		if ( this.model ) {

			this.modelRoot.remove( this.model );
			disposeObject( this.model );
			this.model = null;

		}

	}

	async _rebuildPathTracerScene() {

		if ( ! this.model ) return;
		this._ptReady = false;
		// in PBR mode the BVH is not needed; build it when the user switches to path tracing
		this._ptDirty = ! this.settings.pathTracing;
		if ( this._ptDirty ) {

			this._ptBuildToken = ( this._ptBuildToken ?? 0 ) + 1;
			return;

		}

		const token = this._ptBuildToken = ( this._ptBuildToken ?? 0 ) + 1;
		this._ptReady = false;
		this.dispatchEvent( new CustomEvent( 'ptstatus', { detail: { building: true } } ) );
		// give the browser a frame to paint the status before the BVH build blocks
		await new Promise( r => requestAnimationFrame( () => setTimeout( r, 0 ) ) );
		if ( token !== this._ptBuildToken ) return;
		// the BVH always holds the 'final' scene, whatever inspector mode is showing
		const floorVisible = this.floor.visible;
		this.floor.visible = this.settings.floor;
		try {

			this.pathTracer.setScene( this.scene, this.camera );

		} catch ( err ) {

			console.error( err );
			this.dispatchEvent( new CustomEvent( 'error', { detail: { message: 'Path tracer could not process this model; staying in real-time mode.' } } ) );
			this.dispatchEvent( new CustomEvent( 'ptstatus', { detail: { building: false } } ) );
			return;

		} finally {

			this.floor.visible = floorVisible;

		}

		if ( token !== this._ptBuildToken ) return;
		this._ptReady = true;
		this.pathTracer.bounces = this.settings.bounces;
		this.pathTracer.updateEnvironment();
		this.dispatchEvent( new CustomEvent( 'ptstatus', { detail: { building: false } } ) );

	}

	frame( animate = false ) {

		if ( ! this.model ) return;
		const box = new THREE.Box3().setFromObject( this.model, true );
		const sphere = box.getBoundingSphere( new THREE.Sphere() );
		const fov = THREE.MathUtils.degToRad( this.camera.fov );
		const fitH = sphere.radius / Math.sin( fov / 2 );
		const fitW = sphere.radius / Math.sin( Math.atan( Math.tan( fov / 2 ) * this.camera.aspect ) );
		const dist = Math.max( fitH, fitW ) * 0.92;
		const dir = new THREE.Vector3( 0.55, 0.32, 1 ).normalize();
		const target = sphere.center.clone();
		const position = target.clone().addScaledVector( dir, dist );

		this.camera.near = dist / 200;
		this.camera.far = dist * 50;
		this.camera.updateProjectionMatrix();
		this.camera.focusDistance = dist;
		this.controls.minDistance = sphere.radius * 0.05;
		this.controls.maxDistance = dist * 8;
		this.controls.maxPolarAngle = Math.PI * 0.5 - 0.02;

		if ( animate ) {

			this._focusAnim = { t: 0, fromTarget: this.controls.target.clone(), toTarget: target, fromPos: this.camera.position.clone(), toPos: position };

		} else {

			this.controls.target.copy( target );
			this.camera.position.copy( position );
			this.controls.update();

		}

		this._onCameraChange();

	}

	playClip( index ) {

		if ( ! this.mixer || ! this.clips[ index ] ) return;
		if ( this.action ) this.action.stop();
		this.action = this.mixer.clipAction( this.clips[ index ] );
		this.action.play();
		this.animPlaying = true;
		this.clipIndex = index;
		this.dispatchEvent( new Event( 'animation' ) );

	}

	setAnimationPlaying( playing ) {

		if ( ! this.action ) return;
		this.animPlaying = playing;
		this.action.paused = ! playing;
		this.dispatchEvent( new Event( 'animation' ) );
		if ( ! playing ) this.commitPose();

	}

	seekAnimation( fraction ) {

		if ( ! this.action ) return;
		this.action.time = fraction * this.action.getClip().duration;
		this.mixer.update( 0 );
		if ( ! this.animPlaying ) this.commitPose();

	}

	// ---------------------------------------------------------------- interaction

	_onCameraChange() {

		this._cameraChangedAt = performance.now();
		if ( this._ptReady ) this.pathTracer.updateCamera();

	}

	_onDoubleClick( e ) {

		if ( ! this.model ) return;
		const rect = this.renderer.domElement.getBoundingClientRect();
		const ndc = new THREE.Vector2( ( e.clientX - rect.left ) / rect.width * 2 - 1, - ( e.clientY - rect.top ) / rect.height * 2 + 1 );
		const raycaster = new THREE.Raycaster();
		raycaster.setFromCamera( ndc, this.camera );
		const hit = raycaster.intersectObject( this.model, true )[ 0 ];
		if ( ! hit ) {

			this.frame( true );
			return;

		}

		const offset = this.camera.position.clone().sub( this.controls.target );
		this._focusAnim = {
			t: 0,
			fromTarget: this.controls.target.clone(), toTarget: hit.point.clone(),
			fromPos: this.camera.position.clone(), toPos: hit.point.clone().add( offset ),
		};
		this.camera.focusDistance = offset.length();

	}

	// ---------------------------------------------------------------- frame loop

	get pathTracingActive() {

		const s = this.settings;
		return s.pathTracing && this._ptReady && s.viewMode === 'final' && ! this.animPlaying && ! this.animDirty;

	}

	/** True while the camera moves and the path tracer shows live, reduced-resolution frames. */
	get moving() {

		return this.pathTracingActive && !! this._moving;

	}

	get samples() {

		return this.pathTracer.samples;

	}

	// Keep near/far as tight as the visible content allows so the depth buffer keeps its
	// precision at every zoom level (prevents z-fighting between nearby surfaces in PBR mode).
	_updateClipPlanes() {

		const cam = this.camera;
		const radius = 1; // models are normalised to a unit bounding sphere
		const center = _tmpCenter.set( 0, ( this.modelHeight ?? 1 ) / 2, 0 );
		const d = cam.position.distanceTo( center );
		const floorReach = this.floor.visible ? this.floor.scale.x : 0;
		const far = d + Math.max( radius, floorReach ) * 1.5;
		const near = Math.max( d - radius * 1.2, far / 2000, 1e-4 );
		if ( Math.abs( cam.near - near ) / near > 0.01 || Math.abs( cam.far - far ) / far > 0.01 ) {

			cam.near = near;
			cam.far = far;
			cam.updateProjectionMatrix();
			this._onCameraChange();

		}

	}

	_resize() {

		const { clientWidth: w, clientHeight: h } = this.container;
		if ( ! w || ! h ) return;
		const dpr = Math.min( window.devicePixelRatio, 2 ) * this.settings.resolution;
		this.renderer.setPixelRatio( dpr );
		this.renderer.setSize( w, h );
		this.composer.setSize( w, h );
		this.camera.aspect = w / h;
		this.camera.updateProjectionMatrix();
		this._onCameraChange();

	}

	_tick() {

		this._timer.update();
		const dt = Math.min( this._timer.getDelta(), 0.1 );
		this._delta = dt;

		if ( this._focusAnim ) {

			const a = this._focusAnim;
			a.t = Math.min( a.t + dt / 0.6, 1 );
			const k = 1 - ( 1 - a.t ) ** 3;
			this.controls.target.lerpVectors( a.fromTarget, a.toTarget, k );
			this.camera.position.lerpVectors( a.fromPos, a.toPos, k );
			if ( a.t >= 1 ) this._focusAnim = null;
			this._onCameraChange();

		}

		this.controls.update( dt );
		this._updateClipPlanes();

		if ( this.mixer && this.animPlaying ) {

			this.mixer.update( dt );
			this.dispatchEvent( new Event( 'animtime' ) );

		}

		const active = this.pathTracingActive;
		if ( active !== this._ptActive ) {

			this._ptActive = active;
			this.pathTracer.reset();

		}

		if ( active ) {

			if ( this._updateMotion() ) {

				this._renderMotionFrame();

			} else {

				const pt = this.pathTracer;
				// a restarted accumulation (camera, scene or material change) needs fresh guide buffers,
				// and its first sample is traced whole so no frame shows a partly traced image;
				// afterwards tiles keep the page responsive
				if ( pt.samples === 0 ) this.liveDenoiser.invalidate();
				const tiles = pt.samples < 1 ? 1 : 2;
				pt.tiles.set( tiles, tiles );
				pt.pausePathTracing = pt.samples >= this.settings.maxSamples;
				pt.renderSample();
				this._updateAIDenoise();

			}

		} else {

			if ( this.aiDenoiser.samples > 0 ) this.aiDenoiser.reset();
			this.composer.render( dt );

		}

		while ( this._captureQueue.length ) {

			const resolve = this._captureQueue.shift();
			this.renderer.domElement.toBlob( resolve, 'image/png' );

		}

	}

	// Draws a path traced image to the canvas through the path tracer's own quad, so tone mapping and
	// colour space match exactly. An AI denoised image replaces the accumulation until the next pass
	// lands; otherwise every frame is filtered live.
	_present( target, samples, quad, liveDenoiser ) {

		const renderer = this.renderer;
		const autoClear = renderer.autoClear;
		renderer.autoClear = false;
		renderer.toneMapping = TONE_MAPPING[ this.settings.toneMapping ].three;

		let map = target.texture;
		if ( liveDenoiser === this.liveDenoiser && this.settings.aiDenoise && this.aiDenoiser.ready ) map = this.aiDenoiser.texture;
		else if ( this.settings.liveDenoise ) map = liveDenoiser.render( target, samples, this.scene, this.camera );
		quad.material.map = map;
		quad.render( renderer );
		quad.material.map = target.texture;

		renderer.toneMapping = THREE.NoToneMapping;
		renderer.autoClear = autoClear;

	}

	// True while the camera moves. Also adapts the motion resolution so motion frames hold
	// MOTION_FRAME_MS, measured as unclamped wall time between frames (the browser holds frames
	// back while the GPU is busy).
	_updateMotion() {

		const now = performance.now();
		const frameMs = Math.min( now - ( this._lastFrameAt ?? now ), 250 );
		const wasMoving = this._moving;
		this._lastFrameAt = now;
		this._moving = now - this._cameraChangedAt < MOTION_SETTLE_MS;

		if ( this._moving && wasMoving && frameMs > 0 ) {

			this._motionFrameMs += ( frameMs - this._motionFrameMs ) * 0.2;
			const ideal = this._motionScale * Math.sqrt( MOTION_FRAME_MS / this._motionFrameMs );
			// hysteresis: only resize once the ideal is clearly past the next 5% step
			if ( Math.abs( ideal - this._motionScale ) > 0.075 ) {

				this._motionScale = THREE.MathUtils.clamp( Math.round( ideal * 20 ) / 20, MOTION_SCALE_MIN, MOTION_SCALE_MAX );
				this._motionFrameMs = MOTION_FRAME_MS;

			}

		}

		return this._moving;

	}

	// One whole path traced sample at the motion resolution, denoised live and drawn to the canvas.
	// It uses the path tracer's own low-resolution renderer, which shares the full-resolution one's
	// scene, materials and camera, so neither has to be resized when motion starts or stops.
	_renderMotionFrame() {

		const pt = this.pathTracer;
		const main = pt._pathTracer;
		const low = pt._lowResPathTracer;

		this.renderer.getDrawingBufferSize( _motionSize );
		const width = Math.max( 1, Math.floor( _motionSize.x * this._motionScale ) );
		const height = Math.max( 1, Math.floor( _motionSize.y * this._motionScale ) );
		low.getSize( _motionSize );
		if ( _motionSize.x !== width || _motionSize.y !== height ) low.setSize( width, height );

		low.material = main.material;
		low.alpha = main.alpha;
		low.tiles.set( 1, 1 );
		low.reset();
		low.update();

		if ( pt.isCompiling || low.samples < 1 ) {

			this.composer.render( this._delta );
			return;

		}

		this.motionDenoiser.invalidate();
		this.renderer.setRenderTarget( null );
		pt._quad.material.opacity = 1;
		this._present( low.target, 1, pt._quad, this.motionDenoiser );

	}

	// Denoise every `denoiseEvery` samples, plus once more when the render reaches its sample limit.
	_updateAIDenoise() {

		const ai = this.aiDenoiser;
		const s = this.settings;
		const samples = this.pathTracer.samples;

		// the accumulation restarted (camera, scene or setting change): drop the stale result
		if ( samples < ai.samples ) ai.reset();
		if ( ! s.aiDenoise || ! ai.available || ai.running ) return;

		// fetch the network and compile it for this image size while the first samples accumulate
		const { width, height } = this.pathTracer.target;
		ai.prepare( width, height );

		// a quick first pass, then on multiples of `denoiseEvery`
		const step = Math.max( 1, s.denoiseEvery );
		const next = ai.samples === 0 ? Math.min( FIRST_AI_DENOISE, step ) : ( Math.floor( ai.samples / step ) + 1 ) * step;
		const finished = samples >= s.maxSamples;
		if ( samples >= next || ( finished && ai.samples < samples ) ) {

			ai.denoise( this.pathTracer, this.scene, this.camera );

		}

	}

	capture() {

		return new Promise( resolve => this._captureQueue.push( resolve ) );

	}

	// The geometry was moved by an animation; rebuild the BVH so the path tracer matches the pose.
	async commitPose() {

		this.animDirty = true;
		const token = this._poseToken = ( this._poseToken ?? 0 ) + 1;
		await new Promise( r => setTimeout( r, 150 ) ); // debounce scrubbing
		if ( token !== this._poseToken || this.animPlaying ) return;
		await this._rebuildPathTracerScene();
		if ( token === this._poseToken ) this.animDirty = false;

	}

}
