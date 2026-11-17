import * as THREE from 'three';

const _clearColor = new THREE.Color();
const _white = new THREE.Color( 1, 1, 1 );
const _normal = new THREE.Vector3();
const _hidden = new THREE.MeshBasicMaterial( { visible: false } );

/**
 * Rasterizes the first-hit guide buffers denoisers work from:
 *
 * - 'albedo': base colour (texture × factor), alpha = coverage
 * - 'normal': view-space normal packed to [0, 1], alpha = coverage
 *
 * Refractive and mostly see-through surfaces are left out, so the guides show the first diffuse
 * surface behind glass rather than the glass itself. Nothing is written where the ray escapes.
 */
export class AuxRenderer {

	constructor( renderer ) {

		this.renderer = renderer;
		this._materials = new WeakMap();
		this._planeMaterial = null;

	}

	/**
	 * Renders each pass `{ kind, target, done }` in turn. `done()` runs right after its pass was drawn
	 * (before the next one draws) and its return values are returned in order.
	 */
	render( scene, camera, passes ) {

		const renderer = this.renderer;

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
		const renderTarget = renderer.getRenderTarget();
		renderer.getClearColor( _clearColor );

		scene.background = null;
		scene.overrideMaterial = null;
		renderer.autoClear = true;
		renderer.shadowMap.autoUpdate = false;
		renderer.toneMapping = THREE.NoToneMapping;
		renderer.setClearColor( 0x000000, 0 );
		hidden.forEach( o => o.visible = false );

		const results = passes.map( ( { kind, target, done } ) => {

			for ( const [ mesh, material ] of swapped ) {

				mesh.material = kind === 'normal' && mesh.userData.auxNormal
					? this._planeNormalMaterial( mesh, material, camera )
					: Array.isArray( material ) ? material.map( m => this._auxMaterial( m, kind ) ) : this._auxMaterial( material, kind );

			}

			renderer.setRenderTarget( target );
			renderer.render( scene, camera );
			return done?.();

		} );

		for ( const [ mesh, material ] of swapped ) mesh.material = material;
		hidden.forEach( o => o.visible = true );
		renderer.setRenderTarget( renderTarget );
		renderer.setClearColor( _clearColor, clearAlpha );
		renderer.toneMapping = toneMapping;
		renderer.shadowMap.autoUpdate = shadowAutoUpdate;
		renderer.autoClear = autoClear;
		scene.overrideMaterial = overrideMaterial;
		scene.background = background;

		return results;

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

		if ( ( material.transmission ?? 0 ) > 0 || ( material.transparent && ( material.opacity ?? 1 ) < 0.5 ) ) return _hidden;

		let entry = this._materials.get( material );
		if ( ! entry ) {

			entry = {};
			this._materials.set( material, entry );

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

	dispose() {

		this._planeMaterial?.dispose();

	}

}
