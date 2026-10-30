import * as THREE from 'three';

// Open Image Denoise weights for HDR colour guided by albedo + normal. Pinned to the oidn-web
// release that matches the npm package; fetched from the CDN on first use (about 1.8 MB).
const WEIGHTS_URL = 'https://cdn.jsdelivr.net/gh/pissang/oidn-web@0.5.0/weights/rt_hdr_alb_nrm.tza';

// Conservative size of the widest full-resolution activation per pixel (96 FP32 channels).
const WHOLE_IMAGE_BYTES_PER_PIXEL = 96 * 4;

const _clearColor = new THREE.Color();

/**
 * AI denoiser for the WebGL path tracer.
 *
 * The path-traced HDR frame is read back together with first-hit albedo and normal buffers
 * rendered by the rasterizer, denoised with Open Image Denoise (oidn-web, WebGPU) and handed
 * back as a float texture the viewer draws in place of the noisy image. Every result is tagged
 * with the reset epoch it was started in, so a camera move discards work that is in flight.
 */
export class AIDenoiser {

	constructor( renderer ) {

		this.renderer = renderer;
		this.error = null;

		// sample count of the image currently denoised (or being denoised); 0 after a reset
		this.samples = 0;

		this.texture = null;
		this.textureSamples = 0;

		this._available = !! navigator.gpu;
		this._busy = false;
		this._phase = 'loading';
		this._epoch = 0;
		this._shownEpoch = - 1;
		this._cancel = null;
		this._unet = null;
		this._loading = null;
		this._preparing = null;
		this._preparedSize = null;
		this._tiled = false;
		this._gpu = null;
		this._auxTarget = null;
		this._auxMaterials = new WeakMap();

	}

	get available() {

		return this._available;

	}

	get running() {

		return this._busy;

	}

	// true while a denoised image matching the current path tracer accumulation is available
	get ready() {

		return this.texture !== null && this._shownEpoch === this._epoch;

	}

	/** 'unavailable' | 'loading' | 'running' | 'ready' | 'idle' */
	get status() {

		if ( ! this._available ) return 'unavailable';
		if ( this._busy ) return this._phase;
		return this.ready ? 'ready' : 'idle';

	}

	/** Loads the network ahead of the first denoise. Safe to call repeatedly. */
	init() {

		if ( ! this._available ) return Promise.resolve( null );
		this._loading ??= ( async () => {

			const { initUNetFromURL } = await import( 'oidn-web' );
			this._unet = await initUNetFromURL( WEIGHTS_URL, undefined, { aux: true, hdr: true } );
			return this._unet;

		} )().catch( err => {

			this._available = false;
			this.error = err;
			console.warn( 'AI denoiser unavailable:', err );
			return null;

		} );

		return this._loading;

	}

	/**
	 * Loads the network and builds its GPU pipelines for a `width` x `height` image, so the first
	 * denoise does not stall on shader compilation. Safe to call every frame.
	 */
	prepare( width, height ) {

		if ( ! this._available ) return this._preparing;
		const key = `${ width }x${ height }`;
		if ( this._preparedSize === key ) return this._preparing;

		this._preparedSize = key;
		this._preparing = this.init().then( async unet => {

			if ( ! unet ) return;
			try {

				await unet.prepareForImage( width, height, { wholeImage: this._useWholeImage( unet, width, height ) } );

			} catch ( err ) {

				// the whole image did not fit on this GPU: fall back to tiles
				if ( this._tiled ) throw err;
				this._tiled = true;
				await unet.prepareForImage( width, height );

			}

		} ).catch( err => console.warn( 'AI denoiser warm-up failed:', err ) );

		return this._preparing;

	}

	/** Drops the current result and cancels any pass in flight. Call whenever the image is reset. */
	reset() {

		this._epoch ++;
		this._cancel?.();
		this._cancel = null;
		this.samples = 0;
		this.textureSamples = 0;

	}

	/**
	 * Starts a denoise of the path tracer's current accumulation. The colour and auxiliary
	 * buffers are captured synchronously, so call it right after a sample was rendered.
	 */
	async denoise( pathTracer, scene, camera ) {

		if ( ! this._available || this._busy ) return;

		this._busy = true;
		this._phase = this._unet ? 'running' : 'loading';
		const epoch = this._epoch;
		const samples = pathTracer.samples;
		const target = pathTracer.target;
		const { width, height } = target;
		this.samples = samples;
		const stale = () => epoch !== this._epoch;

		try {

			// capture everything for this frame before anything else renders
			const host = this._hostBuffers( width * height * 4 );
			const color = this.renderer.readRenderTargetPixelsAsync( target, 0, 0, width, height, host.color );
			const [ albedo, normal ] = this._renderAux( scene, camera, width, height, host );

			const unet = this._unet ?? await this.init();
			await this.prepare( width, height );
			const [ colorData, albedoData, normalData ] = await Promise.all( [ color, albedo, normal ] );
			if ( ! unet || stale() ) return;

			sanitizeColor( colorData );
			fillBackgroundAlbedo( albedoData );
			unpackNormals( normalData );
			const buffers = this._ensureGPUBuffers( unet.getDevice(), width, height );
			const queue = buffers.device.queue;
			queue.writeBuffer( buffers.color, 0, colorData );
			queue.writeBuffer( buffers.albedo, 0, albedoData );
			queue.writeBuffer( buffers.normal, 0, normalData );

			this._phase = 'running';
			const execute = wholeImage => new Promise( ( resolve, reject ) => {

				const abort = unet.tileExecute( {
					color: { data: buffers.color, width, height },
					albedo: { data: buffers.albedo, width, height },
					normal: { data: buffers.normal, width, height },
					wholeImage,
					done: resolve,
					error: reject,
				} );

				// an aborted pass never calls done or error, so settle it here
				this._cancel = () => {

					abort();
					resolve( null );

				};

			} );

			let output;
			const wholeImage = this._useWholeImage( unet, width, height );
			try {

				output = await execute( wholeImage );

			} catch ( err ) {

				if ( ! wholeImage || stale() ) throw err;
				console.warn( 'AI denoise: whole-image pass failed, switching to tiles:', err );
				this._tiled = true;
				output = await execute( false );

			}

			this._cancel = null;
			if ( ! output || stale() ) return;

			const texture = this._outputTexture( width, height );
			await this._readOutput( buffers, output.data, texture.image.data );
			if ( stale() ) return;

			patchNonFinite( texture.image.data, colorData );

			texture.needsUpdate = true;
			this.textureSamples = samples;
			this._shownEpoch = epoch;

		} catch ( err ) {

			if ( ! stale() ) {

				console.warn( 'AI denoise failed:', err );
				this.error = err;

			}

		} finally {

			this._cancel = null;
			this._busy = false;

		}

	}

	dispose() {

		this.reset();
		this.texture?.dispose();
		this._auxTarget?.dispose();
		this._destroyGPUBuffers();
		this._unet?.dispose();

	}

	// ---------------------------------------------------------------- internals

	// One dispatch over the whole image is 3-5x faster than OIDN's default overlapping tiles, which
	// process about twice the pixels; it is used whenever the network's full-resolution activations
	// fit in a single storage buffer on this device.
	_useWholeImage( unet, width, height ) {

		return ! this._tiled && width * height * WHOLE_IMAGE_BYTES_PER_PIXEL <= unet.getDevice().limits.maxStorageBufferBindingSize;

	}

	// readback arrays reused between passes (only one pass runs at a time)
	_hostBuffers( length ) {

		if ( this._host?.color.length !== length ) {

			this._host = { color: new Float32Array( length ), albedo: new Float32Array( length ), normal: new Float32Array( length ) };

		}

		return this._host;

	}

	_outputTexture( width, height ) {

		let tex = this.texture;
		if ( ! tex || tex.image.width !== width || tex.image.height !== height ) {

			tex?.dispose();
			tex = this.texture = new THREE.DataTexture( new Float32Array( width * height * 4 ), width, height, THREE.RGBAFormat, THREE.FloatType );
			tex.minFilter = tex.magFilter = THREE.NearestFilter;
			tex.generateMipmaps = false;

		}

		return tex;

	}

	_ensureGPUBuffers( device, width, height ) {

		const size = width * height * 16;
		if ( this._gpu && this._gpu.device === device && this._gpu.size === size ) return this._gpu;

		this._destroyGPUBuffers();
		const input = () => device.createBuffer( { size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST } );
		this._gpu = {
			device, size,
			color: input(),
			albedo: input(),
			normal: input(),
			readback: device.createBuffer( { size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST } ),
		};

		return this._gpu;

	}

	_destroyGPUBuffers() {

		if ( ! this._gpu ) return;
		for ( const k of [ 'color', 'albedo', 'normal', 'readback' ] ) this._gpu[ k ].destroy();
		this._gpu = null;

	}

	// copies the denoised image (alpha carried over from the path tracer) straight into `target`
	async _readOutput( buffers, outputBuffer, target ) {

		const { device, readback, size } = buffers;
		const encoder = device.createCommandEncoder();
		encoder.copyBufferToBuffer( outputBuffer, 0, readback, 0, Math.min( size, outputBuffer.size ) );
		device.queue.submit( [ encoder.finish() ] );
		await readback.mapAsync( GPUMapMode.READ );
		target.set( new Float32Array( readback.getMappedRange(), 0, target.length ) );
		readback.unmap();

	}

	// Renders first-hit albedo and view-space normals with the rasterizer into float targets the
	// size of the path tracer's image, multisampled so edges are antialiased like the traced image.
	_renderAux( scene, camera, width, height, host = this._hostBuffers( width * height * 4 ) ) {

		const renderer = this.renderer;
		// one target serves both passes: each readback is queued before the next pass draws over it
		let target = this._auxTarget;
		if ( ! target || target.width !== width || target.height !== height ) {

			target?.dispose();
			target = this._auxTarget = new THREE.WebGLRenderTarget( width, height, { type: THREE.FloatType, samples: 4 } );

		}

		const swapped = [];
		const hidden = [];
		scene.traverseVisible( o => {

			if ( o.isMesh && o.material ) swapped.push( [ o, o.material ] );
			else if ( o.isPoints || o.isLine || o.isSprite ) hidden.push( o );

		} );

		const background = scene.background;
		const overrideMaterial = scene.overrideMaterial;
		const autoClear = renderer.autoClear;
		const shadowAutoUpdate = renderer.shadowMap.autoUpdate;
		const toneMapping = renderer.toneMapping;
		const clearAlpha = renderer.getClearAlpha();
		renderer.getClearColor( _clearColor );

		scene.background = null;
		scene.overrideMaterial = null;
		renderer.autoClear = true;
		renderer.shadowMap.autoUpdate = false;
		renderer.toneMapping = THREE.NoToneMapping;
		renderer.setClearColor( 0x000000, 0 );
		hidden.forEach( o => o.visible = false );

		const reads = [ 'albedo', 'normal' ].map( kind => {

			for ( const [ mesh, material ] of swapped ) {

				mesh.material = kind === 'normal' && mesh.userData.auxNormal
					? this._planeNormalMaterial( mesh, material, camera )
					: Array.isArray( material ) ? material.map( m => this._auxMaterial( m, kind ) ) : this._auxMaterial( material, kind );

			}

			renderer.setRenderTarget( target );
			renderer.render( scene, camera );
			return renderer.readRenderTargetPixelsAsync( target, 0, 0, width, height, host[ kind ] );

		} );

		for ( const [ mesh, material ] of swapped ) mesh.material = material;
		hidden.forEach( o => o.visible = true );
		renderer.setRenderTarget( null );
		renderer.setClearColor( _clearColor, clearAlpha );
		renderer.toneMapping = toneMapping;
		renderer.shadowMap.autoUpdate = shadowAutoUpdate;
		renderer.autoClear = autoClear;
		scene.overrideMaterial = overrideMaterial;
		scene.background = background;

		return reads;

	}

	// MeshNormalMaterial ignores alpha maps, so a faded plane such as the floor would end in a hard
	// edge on the horizon. Planes flagged with `userData.auxNormal` get their constant view-space
	// normal instead, faded by the same alpha map as their colour.
	_planeNormalMaterial( mesh, material, camera ) {

		const m = this._planeMaterial ??= new THREE.MeshBasicMaterial( { toneMapped: false } );
		_normal.copy( mesh.userData.auxNormal ).transformDirection( mesh.matrixWorld ).transformDirection( camera.matrixWorldInverse );
		m.color.setRGB( _normal.x * 0.5 + 0.5, _normal.y * 0.5 + 0.5, _normal.z * 0.5 + 0.5, THREE.LinearSRGBColorSpace );
		m.setValues( {
			side: material.side,
			alphaMap: material.alphaMap ?? null,
			transparent: !! material.transparent,
			opacity: material.opacity ?? 1,
		} );
		return m;

	}

	_auxMaterial( material, kind ) {

		// OIDN wants the first diffuse surface behind glass rather than the glass itself, so refractive
		// and mostly see-through surfaces are left out of the auxiliary buffers
		if ( ( material.transmission ?? 0 ) > 0 || ( material.transparent && ( material.opacity ?? 1 ) < 0.5 ) ) return _hidden;

		let entry = this._auxMaterials.get( material );
		if ( ! entry ) {

			entry = {};
			this._auxMaterials.set( material, entry );

		}

		const shared = {
			side: material.side,
			alphaTest: material.alphaTest ?? 0,
			alphaMap: material.alphaMap ?? null,
			transparent: !! material.transparent,
			opacity: material.opacity ?? 1,
		};

		if ( kind === 'albedo' ) {

			const m = entry.albedo ??= new THREE.MeshBasicMaterial();
			m.setValues( {
				...shared,
				map: material.map ?? null,
				vertexColors: !! material.vertexColors,
				toneMapped: false,
			} );
			m.color.copy( material.color ?? _white );
			return m;

		}

		const m = entry.normal ??= new THREE.MeshNormalMaterial();
		m.setValues( {
			side: material.side,
			normalMap: material.normalMap ?? null,
			flatShading: !! material.flatShading,
		} );
		if ( material.normalScale ) m.normalScale.copy( material.normalScale );
		m.normalMapType = material.normalMapType ?? THREE.TangentSpaceNormalMap;
		return m;

	}

}

const _white = new THREE.Color( 1, 1, 1 );
const _normal = new THREE.Vector3();
const _hidden = new THREE.MeshBasicMaterial( { visible: false } );

// The path tracer can leave a few negative or non-finite samples; OIDN's HDR transfer curve turns those
// into NaNs that spread across the network's receptive field, so clamp to finite, non-negative radiance.
function sanitizeColor( data ) {

	for ( let i = 0; i < data.length; i ++ ) {

		const v = data[ i ];
		if ( ! ( v >= 0 ) ) data[ i ] = 0;
		else if ( v > 65000 ) data[ i ] = 65000;

	}

}

// Where the primary ray hits nothing (or a faded surface lets it through) the albedo would be black,
// which OIDN reads as "no detail here" and smears dark, tinted noise across low-sample backgrounds.
// Fill the uncovered part with white so the colour itself guides the filter there.
function fillBackgroundAlbedo( data ) {

	for ( let i = 0; i < data.length; i += 4 ) {

		const miss = 1 - data[ i + 3 ];
		if ( miss <= 0 ) continue;
		data[ i ] += miss;
		data[ i + 1 ] += miss;
		data[ i + 2 ] += miss;

	}

}

// Safety net: any pixel the network still could not resolve falls back to the noisy input.
function patchNonFinite( output, input ) {

	for ( let i = 0; i < output.length; i += 4 ) {

		if ( Number.isFinite( output[ i ] + output[ i + 1 ] + output[ i + 2 ] + output[ i + 3 ] ) ) continue;
		output[ i ] = input[ i ];
		output[ i + 1 ] = input[ i + 1 ];
		output[ i + 2 ] = input[ i + 2 ];
		output[ i + 3 ] = input[ i + 3 ];

	}

}

// Normals arrive packed to [0, 1] (and premultiplied by coverage where a faded plane was blended over
// the empty background); OIDN wants vectors in [-1, 1], fading to zero where nothing was hit.
function unpackNormals( data ) {

	for ( let i = 0; i < data.length; i += 4 ) {

		const a = data[ i + 3 ];
		if ( a > 0 ) {

			data[ i ] = ( data[ i ] / a * 2 - 1 ) * a;
			data[ i + 1 ] = ( data[ i + 1 ] / a * 2 - 1 ) * a;
			data[ i + 2 ] = ( data[ i + 2 ] / a * 2 - 1 ) * a;

		} else {

			data[ i ] = data[ i + 1 ] = data[ i + 2 ] = 0;

		}

	}

}
