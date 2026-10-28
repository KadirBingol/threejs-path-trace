import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { FBXLoader } from 'three/addons/loaders/FBXLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js';
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js';
import { USDLoader } from 'three/addons/loaders/USDLoader.js';
import { unzipSync } from 'three/addons/libs/fflate.module.js';

// Decoders are fetched from public CDNs on demand, so the app itself stays a static page.
const DRACO_PATH = 'https://www.gstatic.com/draco/versioned/decoders/1.5.7/';
const BASIS_PATH = `https://cdn.jsdelivr.net/npm/three@0.${ THREE.REVISION }.0/examples/jsm/libs/basis/`;

export const MODEL_EXTENSIONS = [ 'glb', 'gltf', 'fbx', 'obj', 'stl', 'ply', 'dae', '3mf', 'usdz', 'usda', 'usdc', 'usd' ];
export const ENV_EXTENSIONS = [ 'hdr', 'exr' ];

const ext = name => name.split( '.' ).pop().toLowerCase();
const basename = path => decodeURIComponent( path.split( /[\\/]/ ).pop().split( '?' )[ 0 ] ).toLowerCase();

let draco, ktx2;
function gltfLoader( manager, renderer ) {

	draco ??= new DRACOLoader().setDecoderPath( DRACO_PATH );
	if ( ! ktx2 ) {

		ktx2 = new KTX2Loader().setTranscoderPath( BASIS_PATH );
		ktx2.detectSupport( renderer );

	}

	return new GLTFLoader( manager )
		.setDRACOLoader( draco )
		.setKTX2Loader( ktx2 )
		.setMeshoptDecoder( MeshoptDecoder );

}

function meshFromGeometry( geometry, isPointCloud = false ) {

	const hasColors = !! geometry.attributes.color;
	if ( isPointCloud ) {

		return new THREE.Points( geometry, new THREE.PointsMaterial( { size: 0.005, vertexColors: hasColors, sizeAttenuation: true } ) );

	}

	if ( ! geometry.attributes.normal ) geometry.computeVertexNormals();
	return new THREE.Mesh( geometry, new THREE.MeshStandardMaterial( {
		color: hasColors ? 0xffffff : 0xb9b9b9,
		roughness: 0.45,
		metalness: 0.05,
		vertexColors: hasColors,
	} ) );

}

/**
 * Expand .zip archives and index every file by lower-cased basename so that
 * relative references (textures, .bin, .mtl) inside the main file resolve to blobs.
 */
function collectFiles( files ) {

	const entries = [];
	for ( const file of files ) {

		if ( ext( file.name ) === 'zip' ) {

			entries.push( { zip: file } );

		} else {

			entries.push( { file } );

		}

	}

	return Promise.all( entries.map( async e => {

		if ( ! e.zip ) return [ e.file ];
		const data = unzipSync( new Uint8Array( await e.zip.arrayBuffer() ) );
		return Object.entries( data )
			.filter( ( [ path, bytes ] ) => bytes.length && ! path.startsWith( '__MACOSX' ) )
			.map( ( [ path, bytes ] ) => new File( [ bytes ], path ) );

	} ) ).then( lists => lists.flat() );

}

export function pickMainFile( files ) {

	for ( const e of MODEL_EXTENSIONS ) {

		const match = files.find( f => ext( f.name ) === e );
		if ( match ) return match;

	}

	return null;

}

/**
 * @param {File[]} fileList
 * @returns {Promise<{ object: THREE.Object3D, animations: THREE.AnimationClip[], name: string, format: string }>}
 */
export async function loadFromFiles( fileList, renderer, onProgress ) {

	const files = await collectFiles( fileList );
	const main = pickMainFile( files );
	if ( ! main ) throw new Error( `No supported model found. Supported: ${ MODEL_EXTENSIONS.join( ', ' ) } (or a .zip containing one).` );

	const blobs = new Map();
	for ( const f of files ) blobs.set( basename( f.name ), URL.createObjectURL( f ) );

	const manager = new THREE.LoadingManager();
	manager.setURLModifier( url => {

		if ( url.startsWith( 'data:' ) ) return url;
		return blobs.get( basename( url ) ) ?? url;

	} );
	manager.onProgress = ( _, loaded, total ) => onProgress?.( loaded / Math.max( total, 1 ) );

	const mainUrl = blobs.get( basename( main.name ) );
	const name = main.name.split( /[\\/]/ ).pop().replace( /\.[^.]+$/, '' );

	try {

		const result = await loadUrl( mainUrl, ext( main.name ), manager, renderer, files );
		return { ...result, name, format: ext( main.name ).toUpperCase() };

	} finally {

		// textures are decoded into GPU-ready images by now; release the blobs a bit later
		setTimeout( () => blobs.forEach( u => URL.revokeObjectURL( u ) ), 5000 );

	}

}

export async function loadFromUrl( url, renderer, onProgress ) {

	const manager = new THREE.LoadingManager();
	const extension = ext( new URL( url, location.href ).pathname );
	const result = await loadUrl( url, extension, manager, renderer, [], onProgress );
	const name = decodeURIComponent( new URL( url, location.href ).pathname.split( '/' ).pop() ).replace( /\.[^.]+$/, '' );
	return { ...result, name, format: extension.toUpperCase() };

}

async function loadUrl( url, extension, manager, renderer, files = [], onProgress ) {

	const progress = e => {

		if ( e.lengthComputable && onProgress ) onProgress( e.loaded / e.total );

	};

	switch ( extension ) {

		case 'glb':
		case 'gltf': {

			const gltf = await gltfLoader( manager, renderer ).loadAsync( url, progress );
			const object = gltf.scene || gltf.scenes[ 0 ];
			return { object, animations: gltf.animations ?? [] };

		}

		case 'fbx': {

			const object = await new FBXLoader( manager ).loadAsync( url, progress );
			return { object, animations: object.animations ?? [] };

		}

		case 'obj': {

			const loader = new OBJLoader( manager );
			const mtl = files.find( f => ext( f.name ) === 'mtl' );
			if ( mtl ) {

				const materials = new MTLLoader( manager ).parse( await mtl.text(), '' );
				materials.preload();
				loader.setMaterials( materials );

			}

			return { object: await loader.loadAsync( url, progress ), animations: [] };

		}

		case 'stl': {

			const geometry = await new STLLoader( manager ).loadAsync( url, progress );
			return { object: meshFromGeometry( geometry ), animations: [] };

		}

		case 'ply': {

			const geometry = await new PLYLoader( manager ).loadAsync( url, progress );
			return { object: meshFromGeometry( geometry, ! geometry.index ), animations: [] };

		}

		case 'dae': {

			const collada = await new ColladaLoader( manager ).loadAsync( url, progress );
			return { object: collada.scene, animations: collada.scene.animations ?? [] };

		}

		case '3mf': {

			const object = await new ThreeMFLoader( manager ).loadAsync( url, progress );
			object.rotation.x = - Math.PI / 2; // 3MF is Z-up
			return { object, animations: [] };

		}

		case 'usdz':
		case 'usda':
		case 'usdc':
		case 'usd': {

			const object = await new USDLoader( manager ).loadAsync( url, progress );
			return { object, animations: [] };

		}

		default:
			throw new Error( `Unsupported format: .${ extension }` );

	}

}
