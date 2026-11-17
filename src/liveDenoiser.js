import * as THREE from 'three';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import { AuxRenderer } from './auxBuffers.js';

// The filter runs on the GPU every frame, so it needs no readback and keeps up with the path tracer
// while the camera moves. It is an edge-avoiding à-trous wavelet filter (Dammertz et al. 2010, with
// the luminance weighting of SVGF, Schied et al. 2017):
//
//   1. demodulate: divide the noisy colour by first-hit albedo, so textures never get blurred
//   2. filter the remaining lighting with a 5×5 B3-spline kernel whose step doubles each pass,
//      stopping at normal, depth and luminance edges
//   3. remodulate: multiply the albedo back in
//
// The number of passes falls as samples accumulate, so the image sharpens as it converges.

const ALBEDO_FLOOR = 0.02;
const MAX_PASSES = 5;

const vertexShader = /* glsl */`
	varying vec2 vUv;
	void main() {
		vUv = uv;
		gl_Position = vec4( position.xy, 0.0, 1.0 );
	}
`;

const common = /* glsl */`
	#include <packing>

	uniform sampler2D tAlbedo;
	uniform vec2 texel;
	varying vec2 vUv;

	float luma( vec3 c ) {
		return dot( c, vec3( 0.2126, 0.7152, 0.0722 ) );
	}

	// where the ray escapes, or passes a faded surface, the colour itself is the signal: albedo 1
	vec3 albedoAt( vec2 uv ) {
		vec4 a = texture2D( tAlbedo, uv );
		return max( a.rgb + ( 1.0 - a.a ), vec3( ${ ALBEDO_FLOOR } ) );
	}
`;

const DemodulateShader = {
	uniforms: {
		tColor: { value: null },
		tAlbedo: { value: null },
		texel: { value: new THREE.Vector2() },
	},
	vertexShader,
	fragmentShader: /* glsl */`
		uniform sampler2D tColor;
		${ common }

		vec3 irradiance( vec2 uv ) {
			return max( texture2D( tColor, uv ).rgb, vec3( 0.0 ) ) / albedoAt( uv );
		}

		void main() {

			vec3 c = irradiance( vUv );

			// local luminance variance seeds the edge-stopping function of the first pass
			float m1 = 0.0;
			float m2 = 0.0;
			for ( int y = - 1; y <= 1; y ++ ) {
				for ( int x = - 1; x <= 1; x ++ ) {
					float l = luma( irradiance( vUv + vec2( x, y ) * texel ) );
					m1 += l;
					m2 += l * l;
				}
			}
			m1 /= 9.0;
			m2 /= 9.0;

			gl_FragColor = vec4( c, max( m2 - m1 * m1, 0.0 ) );

		}
	`,
};

const AtrousShader = {
	uniforms: {
		tInput: { value: null },
		tAlbedo: { value: null },
		tNormal: { value: null },
		tDepth: { value: null },
		texel: { value: new THREE.Vector2() },
		stepSize: { value: 1 },
		cameraNear: { value: 0.1 },
		cameraFar: { value: 100 },
		sigmaLuminance: { value: 4 },
		sigmaNormal: { value: 128 },
		sigmaDepth: { value: 1 },
		backgroundSmoothing: { value: 0 },
		pass: { value: 0 },
		surfacePasses: { value: 5 },
	},
	vertexShader,
	fragmentShader: /* glsl */`
		uniform sampler2D tInput;
		uniform sampler2D tNormal;
		uniform sampler2D tDepth;
		uniform float stepSize;
		uniform float cameraNear;
		uniform float cameraFar;
		uniform float sigmaLuminance;
		uniform float sigmaNormal;
		uniform float sigmaDepth;
		uniform float backgroundSmoothing;
		uniform int pass;
		uniform int surfacePasses;
		${ common }

		float depthAt( vec2 uv ) {
			return - perspectiveDepthToViewZ( texture2D( tDepth, uv ).x, cameraNear, cameraFar );
		}

		// xyz: unit normal; w: 1 where a surface was hit
		vec4 normalAt( vec2 uv ) {
			vec4 n = texture2D( tNormal, uv );
			if ( n.a < 0.01 ) return vec4( 0.0 );
			return vec4( normalize( n.rgb / n.a * 2.0 - 1.0 ), 1.0 );
		}

		void main() {

			vec4 center = texture2D( tInput, vUv );
			vec4 nC = normalAt( vUv );

			// surfaces stop after the pass count their sample count calls for; a blurred backdrop
			// always gets every pass, since its noise is coarse and there is no detail to lose
			if ( pass >= surfacePasses && ( nC.w > 0.0 || backgroundSmoothing == 0.0 ) ) {
				gl_FragColor = center;
				return;
			}
			float zC = depthAt( vUv );
			vec2 dz = vec2( depthAt( vUv + vec2( texel.x, 0.0 ) ) - zC, depthAt( vUv + vec2( 0.0, texel.y ) ) - zC );
			float lC = luma( center.rgb );

			// variance smoothed over a 3×3 neighbourhood keeps the luminance weight stable
			float variance = 0.0;
			for ( int y = - 1; y <= 1; y ++ ) {
				for ( int x = - 1; x <= 1; x ++ ) {
					float k = ( x == 0 ? 0.5 : 0.25 ) * ( y == 0 ? 0.5 : 0.25 );
					variance += k * texture2D( tInput, vUv + vec2( x, y ) * texel ).a;
				}
			}
			float lumaScale = 1.0 / ( sigmaLuminance * sqrt( max( variance, 0.0 ) ) + 1e-4 );

			vec3 sum = vec3( 0.0 );
			float sumVariance = 0.0;
			float sumWeight = 0.0;
			for ( int y = - 2; y <= 2; y ++ ) {
				for ( int x = - 2; x <= 2; x ++ ) {

					vec2 offset = vec2( x, y ) * stepSize;
					vec2 uv = vUv + offset * texel;
					vec4 s = texture2D( tInput, uv );

					float kx = x == 0 ? 0.375 : ( abs( x ) == 1 ? 0.25 : 0.0625 );
					float ky = y == 0 ? 0.375 : ( abs( y ) == 1 ? 0.25 : 0.0625 );

					vec4 nS = normalAt( uv );
					float w;
					float lumaWeightScale = 1.0;
					if ( nC.w != nS.w ) {
						w = 0.0;
					} else if ( nC.w == 0.0 ) {
						w = 1.0; // background next to background: a blurred backdrop has no detail to keep
						lumaWeightScale = 1.0 - backgroundSmoothing;
					} else {
						float wN = pow( max( dot( nC.xyz, nS.xyz ), 0.0 ), sigmaNormal );
						float wZ = abs( zC - depthAt( uv ) ) / ( sigmaDepth * abs( dot( dz, offset ) ) + 1e-3 * zC );
						w = wN * exp( - wZ );
					}
					w *= kx * ky * exp( - abs( lC - luma( s.rgb ) ) * lumaScale * lumaWeightScale );

					sum += s.rgb * w;
					sumVariance += s.a * w * w;
					sumWeight += w;

				}
			}

			gl_FragColor = vec4( sum / sumWeight, sumVariance / ( sumWeight * sumWeight ) );

		}
	`,
};

const RemodulateShader = {
	uniforms: {
		tInput: { value: null },
		tColor: { value: null },
		tAlbedo: { value: null },
		texel: { value: new THREE.Vector2() },
	},
	vertexShader,
	fragmentShader: /* glsl */`
		uniform sampler2D tInput;
		uniform sampler2D tColor;
		${ common }

		void main() {
			gl_FragColor = vec4( texture2D( tInput, vUv ).rgb * albedoAt( vUv ), texture2D( tColor, vUv ).a );
		}
	`,
};

function target( options ) {

	return new THREE.WebGLRenderTarget( 1, 1, {
		type: THREE.HalfFloatType,
		minFilter: THREE.NearestFilter,
		magFilter: THREE.NearestFilter,
		depthBuffer: false,
		generateMipmaps: false,
		...options,
	} );

}

/**
 * Real-time denoiser for the path tracer's accumulation buffer. Call `render()` every frame with the
 * path tracer's target; the guides are re-rasterized only when `invalidate()` was called since.
 */
export class LiveDenoiser {

	constructor( renderer ) {

		this.renderer = renderer;
		this._aux = new AuxRenderer( renderer );
		this._auxValid = false;

		this._albedo = target( { depthBuffer: true } );
		this._normal = target( { depthBuffer: true, depthTexture: new THREE.DepthTexture( 1, 1 ) } );
		this._ping = target();
		this._pong = target();
		this._output = target( { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter } );

		this._demodulate = new FullScreenQuad( new THREE.ShaderMaterial( DemodulateShader ) );
		this._atrous = new FullScreenQuad( new THREE.ShaderMaterial( AtrousShader ) );
		this._remodulate = new FullScreenQuad( new THREE.ShaderMaterial( RemodulateShader ) );

	}

	get texture() {

		return this._output.texture;

	}

	/** The scene or camera changed: re-render the guide buffers before the next filter pass. */
	invalidate() {

		this._auxValid = false;

	}

	/** Number of à-trous passes for a sample count: wide while noisy, narrowing as the image converges. */
	static passesFor( samples ) {

		if ( samples < 2 ) return MAX_PASSES;
		if ( samples < 6 ) return 4;
		if ( samples < 24 ) return 3;
		if ( samples < 96 ) return 2;
		return 1;

	}

	/**
	 * Tolerance of the luminance edge-stopping weight. With one sample nearly every luminance step is
	 * noise (stochastic transparency turns faded surfaces into black-and-white speckle), so only
	 * geometry stops the filter; the weight tightens to SVGF's default as samples accumulate.
	 */
	static luminanceSigmaFor( samples ) {

		return 4 + 28 / Math.max( samples, 1 );

	}

	/** Filters `source` (a path tracer render target) and returns the denoised texture. */
	render( source, samples, scene, camera ) {

		// a blurred backdrop is smooth by construction, so its sampling noise is averaged freely;
		// a sharp one keeps the luminance edge test that protects its detail
		this._atrous.material.uniforms.backgroundSmoothing.value = scene.backgroundBlurriness > 0 ? 1 : 0;

		const renderer = this.renderer;
		const { width, height } = source;
		this._setSize( width, height );

		if ( ! this._auxValid ) {

			this._aux.render( scene, camera, [
				{ kind: 'albedo', target: this._albedo },
				{ kind: 'normal', target: this._normal },
			] );
			this._auxValid = true;

		}

		const renderTarget = renderer.getRenderTarget();
		const autoClear = renderer.autoClear;
		renderer.autoClear = false;

		const demodulate = this._demodulate.material.uniforms;
		demodulate.tColor.value = source.texture;
		demodulate.tAlbedo.value = this._albedo.texture;
		demodulate.texel.value.set( 1 / width, 1 / height );
		renderer.setRenderTarget( this._ping );
		this._demodulate.render( renderer );

		const atrous = this._atrous.material.uniforms;
		atrous.tAlbedo.value = this._albedo.texture;
		atrous.tNormal.value = this._normal.texture;
		atrous.tDepth.value = this._normal.depthTexture;
		atrous.texel.value.set( 1 / width, 1 / height );
		atrous.sigmaLuminance.value = LiveDenoiser.luminanceSigmaFor( samples );
		atrous.cameraNear.value = camera.near;
		atrous.cameraFar.value = camera.far;

		let read = this._ping;
		let write = this._pong;
		atrous.surfacePasses.value = LiveDenoiser.passesFor( samples );
		const passes = atrous.backgroundSmoothing.value > 0 ? MAX_PASSES : atrous.surfacePasses.value;
		for ( let i = 0; i < passes; i ++ ) {

			atrous.tInput.value = read.texture;
			atrous.pass.value = i;
			atrous.stepSize.value = 1 << i;
			renderer.setRenderTarget( write );
			this._atrous.render( renderer );
			[ read, write ] = [ write, read ];

		}

		const remodulate = this._remodulate.material.uniforms;
		remodulate.tInput.value = read.texture;
		remodulate.tColor.value = source.texture;
		remodulate.tAlbedo.value = this._albedo.texture;
		renderer.setRenderTarget( this._output );
		this._remodulate.render( renderer );

		renderer.setRenderTarget( renderTarget );
		renderer.autoClear = autoClear;

		return this._output.texture;

	}

	_setSize( width, height ) {

		if ( this._output.width === width && this._output.height === height ) return;

		for ( const t of [ this._albedo, this._normal, this._ping, this._pong, this._output ] ) t.setSize( width, height );
		this._auxValid = false;

	}

	dispose() {

		for ( const t of [ this._albedo, this._normal, this._ping, this._pong, this._output ] ) t.dispose();
		this._normal.depthTexture.dispose();
		for ( const q of [ this._demodulate, this._atrous, this._remodulate ] ) {

			q.material.dispose();
			q.dispose();

		}

		this._aux.dispose();

	}

}
