import './style.css';
import { Viewer, HDRIS, DEFAULTS, hdriThumb } from './viewer.js';
import { loadFromFiles, loadFromUrl, ENV_EXTENSIONS } from './loaders.js';

const KHRONOS = 'https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/main/Models';
const SAMPLES = [
	{ id: 'DamagedHelmet', name: 'Damaged Helmet', note: 'PBR · emissive', thumb: 'png' },
	{ id: 'ChronographWatch', name: 'Chronograph Watch', note: 'Metals · glass' },
	{ id: 'CarConcept', name: 'Car Concept', note: 'Clearcoat · 12 MB' },
	{ id: 'SheenChair', name: 'Sheen Chair', note: 'Fabric sheen' },
	{ id: 'ToyCar', name: 'Toy Car', note: 'Transmission · clearcoat' },
	{ id: 'MaterialsVariantsShoe', name: 'Sneaker', note: 'Scanned PBR' },
	{ id: 'AntiqueCamera', name: 'Antique Camera', note: 'Worn metal · 17 MB' },
	{ id: 'DragonAttenuation', name: 'Glass Dragon', note: 'Volume · attenuation' },
	{ id: 'GlassHurricaneCandleHolder', name: 'Candle Holder', note: 'Refraction' },
	{ id: 'ABeautifulGame', name: 'Chess Set', note: 'Glass · 43 MB' },
];
const sampleUrl = id => `${ KHRONOS }/${ id }/glTF-Binary/${ id }.glb`;
const sampleThumb = s => `${ KHRONOS }/${ s.id }/screenshot/screenshot.${ s.thumb ?? 'jpg' }`;

const $ = sel => document.querySelector( sel );
const el = ( tag, attrs = {}, ...children ) => {

	const e = document.createElement( tag );
	for ( const [ k, v ] of Object.entries( attrs ) ) {

		if ( k.startsWith( 'on' ) ) e.addEventListener( k.slice( 2 ), v );
		else if ( k === 'style' ) e.style.cssText = v;
		else e.setAttribute( k, v );

	}

	e.append( ...children.filter( c => c != null ) );
	return e;

};

// ---------------------------------------------------------------- persisted settings

const STORE_KEY = 'threejs-path-trace-settings-v2';
// saved under the project's previous name: v2 carries over as is, v1 saved the old AgX default
const RENAMED_STORE_KEY = 'lumen-viewer-settings-v2';
const LEGACY_STORE_KEY = 'lumen-viewer-settings-v1';
const PERSIST = Object.keys( DEFAULTS ).filter( k => ! [ 'viewMode', 'autoRotate' ].includes( k ) );
function loadStored() {

	try {

		let s = JSON.parse( localStorage.getItem( STORE_KEY ) ) ?? JSON.parse( localStorage.getItem( RENAMED_STORE_KEY ) );
		if ( ! s ) {

			// carry the v1 settings over but pick up the new tone mapping default
			s = JSON.parse( localStorage.getItem( LEGACY_STORE_KEY ) ) ?? {};
			delete s.toneMapping;

		}

		if ( typeof s.hdri === 'string' && s.hdri.startsWith( 'custom:' ) ) delete s.hdri;
		return Object.fromEntries( Object.entries( s ).filter( ( [ k ] ) => PERSIST.includes( k ) ) );

	} catch {

		return {};

	}

}

function saveStored() {

	try {

		localStorage.setItem( STORE_KEY, JSON.stringify( Object.fromEntries( PERSIST.map( k => [ k, viewer.settings[ k ] ] ) ) ) );

	} catch { /* storage unavailable */ }

}

// ---------------------------------------------------------------- viewer

const viewer = new Viewer( $( '#viewport' ) );
if ( import.meta.env.DEV ) window.viewer = viewer;
viewer.set( loadStored() );
const params = new URLSearchParams( location.search );
if ( params.get( 'hdri' ) ) viewer.set( { hdri: params.get( 'hdri' ) } );

let saveTimer;
function update( patch ) {

	viewer.set( patch );
	sync();
	clearTimeout( saveTimer );
	saveTimer = setTimeout( saveStored, 300 );

}

// ---------------------------------------------------------------- toast & loading

let toastTimer;
function toast( message, isError = false ) {

	const t = $( '#toast' );
	t.textContent = message;
	t.classList.toggle( 'error', isError );
	t.classList.add( 'show' );
	clearTimeout( toastTimer );
	toastTimer = setTimeout( () => t.classList.remove( 'show' ), isError ? 6000 : 2500 );

}

viewer.addEventListener( 'error', e => toast( e.detail.message, true ) );

function setLoading( text, progress ) {

	const box = $( '#loading' );
	if ( text === null ) {

		box.hidden = true;
		return;

	}

	box.hidden = false;
	$( '#loading-text' ).textContent = text;
	$( '#loading-progress' ).style.width = `${ Math.round( ( progress ?? 0 ) * 100 ) }%`;

}

// ---------------------------------------------------------------- model loading

let loadToken = 0;
async function load( task, label ) {

	const token = ++ loadToken;
	setLoading( label, 0 );
	try {

		const result = await task( p => token === loadToken && setLoading( label, p ) );
		if ( token !== loadToken ) return;
		setLoading( 'Preparing scene', 1 );
		await viewer.setModel( result.object, result );

	} catch ( err ) {

		console.error( err );
		if ( token === loadToken ) toast( err.message || 'Could not load this model.', true );

	} finally {

		if ( token === loadToken ) setLoading( null );

	}

}

const loadSample = s => load( p => loadFromUrl( sampleUrl( s.id ), viewer.renderer, p ), `Loading ${ s.name }` );

async function handleFiles( files ) {

	files = [ ...files ];
	if ( ! files.length ) return;
	const ext = f => f.name.split( '.' ).pop().toLowerCase();
	const envs = files.filter( f => ENV_EXTENSIONS.includes( ext( f ) ) );
	const rest = files.filter( f => ! ENV_EXTENSIONS.includes( ext( f ) ) );
	if ( envs.length && ! rest.length ) {

		await viewer.loadEnvironmentFile( envs[ 0 ] );
		sync();
		return;

	}

	closeSheets();
	await load( p => loadFromFiles( rest, viewer.renderer, p ), `Opening ${ rest.length > 1 ? rest.length + ' files' : rest[ 0 ].name }` );

}

viewer.addEventListener( 'model', e => {

	const info = e.detail;
	document.title = `${ info.name } · threejs-path-trace`;
	$( '#model-name' ).textContent = info.name;
	const fmt = n => n >= 1e6 ? ( n / 1e6 ).toFixed( 2 ) + 'M' : n >= 1e3 ? ( n / 1e3 ).toFixed( 1 ) + 'k' : String( n );
	$( '#model-meta' ).textContent = [ info.format, `${ fmt( info.triangles ) } triangles`, `${ info.materials } materials` ].filter( Boolean ).join( ' · ' );
	renderTab();
	setupAnimationBar();

} );

// ---------------------------------------------------------------- drag & drop (files and folders)

async function readEntry( entry, path = '' ) {

	if ( entry.isFile ) {

		const file = await new Promise( ( res, rej ) => entry.file( res, rej ) );
		return [ new File( [ file ], path + file.name, { type: file.type } ) ];

	}

	const reader = entry.createReader();
	const all = [];
	for ( ;; ) {

		const batch = await new Promise( ( res, rej ) => reader.readEntries( res, rej ) );
		if ( ! batch.length ) break;
		all.push( ...batch );

	}

	return ( await Promise.all( all.map( e => readEntry( e, path + entry.name + '/' ) ) ) ).flat();

}

let dragDepth = 0;
window.addEventListener( 'dragenter', e => {

	e.preventDefault();
	dragDepth ++;
	$( '#drop' ).hidden = false;

} );
window.addEventListener( 'dragleave', () => {

	if ( -- dragDepth <= 0 ) {

		dragDepth = 0;
		$( '#drop' ).hidden = true;

	}

} );
window.addEventListener( 'dragover', e => e.preventDefault() );
window.addEventListener( 'drop', async e => {

	e.preventDefault();
	dragDepth = 0;
	$( '#drop' ).hidden = true;
	const items = [ ...( e.dataTransfer.items ?? [] ) ];
	const entries = items.map( i => i.webkitGetAsEntry?.() ).filter( Boolean );
	const files = entries.length
		? ( await Promise.all( entries.map( en => readEntry( en ) ) ) ).flat()
		: [ ...e.dataTransfer.files ];
	handleFiles( files );

} );

$( '#file-input' ).addEventListener( 'change', e => {

	handleFiles( e.target.files );
	e.target.value = '';

} );
$( '#env-input' ).addEventListener( 'change', async e => {

	if ( e.target.files[ 0 ] ) await viewer.loadEnvironmentFile( e.target.files[ 0 ] );
	e.target.value = '';
	sync();

} );

// ---------------------------------------------------------------- sheets

function openSheet( id ) {

	closeSheets();
	$( id ).hidden = false;

}

function closeSheets() {

	document.querySelectorAll( '.sheet' ).forEach( s => s.hidden = true );

}

document.querySelectorAll( '.sheet' ).forEach( sheet => sheet.addEventListener( 'click', e => {

	if ( e.target === sheet || e.target.closest( '[data-close]' ) ) closeSheets();

} ) );

const grid = $( '#sample-grid' );
for ( const s of SAMPLES ) {

	grid.append( el( 'button', { onclick: () => {

		closeSheets();
		loadSample( s );

	} },
	el( 'img', { src: sampleThumb( s ), alt: '', loading: 'lazy', onerror: e => e.target.style.visibility = 'hidden' } ),
	el( 'span', {}, s.name ),
	el( 'small', {}, s.note ) ) );

}

// ---------------------------------------------------------------- render mode

function setRenderMode( mode ) {

	viewer.setRenderMode( mode );
	update( {} );
	toast( mode === 'pbr' ? 'PBR: real-time rasterizer' : 'Path tracing: hold the camera still to converge' );

}

document.querySelectorAll( '#mode-switch [data-mode]' ).forEach( b => b.addEventListener( 'click', () => {

	if ( viewer.renderMode !== b.dataset.mode ) setRenderMode( b.dataset.mode );

} ) );

// ---------------------------------------------------------------- toolbar

const actions = {
	models: () => openSheet( '#models' ),
	open: () => $( '#file-input' ).click(),
	frame: () => viewer.frame( true ),
	rotate: () => update( { autoRotate: ! viewer.settings.autoRotate } ),
	pathtrace: () => setRenderMode( viewer.renderMode === 'pbr' ? 'pathtracing' : 'pbr' ),
	screenshot: async () => {

		const blob = await viewer.capture();
		if ( ! blob ) return toast( 'Screenshot failed', true );
		const a = el( 'a', { href: URL.createObjectURL( blob ), download: `${ viewer.modelInfo?.name ?? 'render' }-${ viewer.samples | 0 }spp.png` } );
		a.click();
		setTimeout( () => URL.revokeObjectURL( a.href ), 1000 );
		toast( 'Screenshot saved' );

	},
	settings: () => {

		$( '#panel' ).classList.toggle( 'open' );
		sync();

	},
	fullscreen: () => document.fullscreenElement ? document.exitFullscreen() : $( '#app' ).requestFullscreen?.(),
};

document.addEventListener( 'click', e => {

	const btn = e.target.closest( '[data-action]' );
	if ( btn && actions[ btn.dataset.action ] ) actions[ btn.dataset.action ]();

} );

// ---------------------------------------------------------------- settings panel

const syncers = [];
function bind( key, read, write ) {

	syncers.push( () => write( viewer.settings[ key ] ) );
	return v => update( { [ key ]: read( v ) } );

}

function row( label, ...controls ) {

	return el( 'div', { class: 'row' }, el( 'label', {}, label ), el( 'div', { class: 'control' }, ...controls ) );

}

function slider( key, label, min, max, step, format = v => v ) {

	const out = el( 'output' );
	const input = el( 'input', { type: 'range', min, max, step } );
	const set = bind( key, Number, v => {

		input.value = v;
		out.textContent = format( v );

	} );
	input.addEventListener( 'input', () => set( input.value ) );
	return row( label, input, out );

}

function toggle( key, label ) {

	const input = el( 'input', { type: 'checkbox' } );
	const set = bind( key, Boolean, v => input.checked = v );
	input.addEventListener( 'change', () => set( input.checked ) );
	return row( label, el( 'span', { class: 'switch' }, input, el( 'span' ) ) );

}

function select( key, label, options ) {

	const input = el( 'select', {}, ...options.map( ( [ v, text ] ) => el( 'option', { value: v }, text ) ) );
	const isNum = typeof options[ 0 ][ 0 ] === 'number';
	const set = bind( key, v => isNum ? Number( v ) : v, v => input.value = v );
	input.addEventListener( 'change', () => set( input.value ) );
	return row( label, input );

}

function color( key, label ) {

	const input = el( 'input', { type: 'color' } );
	const set = bind( key, String, v => input.value = v );
	input.addEventListener( 'input', () => set( input.value ) );
	return row( label, input );

}

function segmented( key, options ) {

	const buttons = options.map( ( [ v, text ] ) => el( 'button', { onclick: () => set( v ) }, text ) );
	const set = bind( key, v => v, v => buttons.forEach( ( b, i ) => b.setAttribute( 'aria-pressed', options[ i ][ 0 ] === v ) ) );
	return el( 'div', { class: 'row' }, el( 'div', { class: 'segmented' }, ...buttons ) );

}

function when( predicate, ...children ) {

	const wrap = el( 'div', {}, ...children );
	syncers.push( () => wrap.hidden = ! predicate( viewer.settings ) );
	return wrap;

}

function section( title, ...children ) {

	return el( 'div', { class: 'section' }, el( 'h3', {}, title ), ...children );

}

const deg = v => `${ Math.round( v ) }°`;
const fixed = n => v => Number( v ).toFixed( n );

function hdriGrid() {

	const grid = el( 'div', { class: 'hdri-grid' } );
	for ( const h of HDRIS ) {

		const b = el( 'button', {
			title: h.name,
			class: h.builtin ? 'room' : '',
			style: h.builtin ? '' : `background-image:url(${ hdriThumb( h.id ) })`,
			onclick: () => update( { hdri: h.id } ),
		}, el( 'span', {}, h.name ) );
		b.dataset.id = h.id;
		grid.append( b );

	}

	syncers.push( () => grid.querySelectorAll( 'button' ).forEach( b => b.setAttribute( 'aria-pressed', b.dataset.id === viewer.settings.hdri ) ) );
	viewer.addEventListener( 'envloading', e => grid.querySelector( `[data-id="${ e.detail.id }"]` )?.classList.add( 'loading' ) );
	viewer.addEventListener( 'envloaded', () => grid.querySelectorAll( '.loading' ).forEach( b => b.classList.remove( 'loading' ) ) );
	return grid;

}

const TABS = {
	Lighting: () => [
		section( 'Environment',
			hdriGrid(),
			el( 'button', { class: 'ghost', onclick: () => $( '#env-input' ).click() }, 'Load your own HDR / EXR…' ),
		),
		section( 'Light',
			slider( 'envIntensity', 'Intensity', 0, 4, 0.01, fixed( 2 ) ),
			slider( 'envRotation', 'Rotation', 0, 360, 1, deg ),
			slider( 'exposure', 'Exposure', - 3, 3, 0.05, v => `${ v > 0 ? '+' : '' }${ Number( v ).toFixed( 2 ) } EV` ),
		),
		section( 'Key light',
			toggle( 'keyLight', 'Directional light' ),
			when( s => s.keyLight,
				slider( 'keyIntensity', 'Intensity', 0, 10, 0.05, fixed( 2 ) ),
				slider( 'keyAzimuth', 'Direction', 0, 360, 1, deg ),
				slider( 'keyElevation', 'Height', 5, 90, 1, deg ),
			),
		),
	],
	Scene: () => [
		section( 'Background',
			segmented( 'background', [ [ 'environment', 'Environment' ], [ 'gradient', 'Gradient' ], [ 'color', 'Solid' ] ] ),
			when( s => s.background === 'environment', slider( 'backgroundBlur', 'Blur', 0, 1, 0.01, fixed( 2 ) ) ),
			when( s => s.background === 'gradient', color( 'gradientTop', 'Top' ), color( 'gradientBottom', 'Bottom' ) ),
			when( s => s.background === 'color', color( 'backgroundColor', 'Color' ) ),
		),
		section( 'Ground',
			toggle( 'floor', 'Floor & shadows' ),
			when( s => s.floor, color( 'floorColor', 'Floor color' ) ),
		),
		section( 'Camera',
			slider( 'fov', 'Field of view', 10, 90, 1, deg ),
			toggle( 'autoRotate', 'Auto-rotate' ),
			toggle( 'dof', 'Depth of field' ),
			when( s => s.dof, slider( 'aperture', 'Aperture', 0.005, 0.2, 0.005, fixed( 3 ) ),
				el( 'p', { class: 'muted', style: 'text-align:left;margin:4px 0 0' }, 'Rendered by the path tracer. Double-click the model to set the focus point.' ) ),
		),
	],
	Render: () => [
		section( 'Render mode',
			segmented( 'pathTracing', [ [ false, 'PBR (real-time)' ], [ true, 'Path tracing' ] ] ),
			when( s => s.pathTracing,
				select( 'maxSamples', 'Samples', [ 128, 256, 512, 1024, 2048, 4096, 16384 ].map( n => [ n, `${ n } spp` ] ) ),
				slider( 'bounces', 'Light bounces', 1, 20, 1 ),
				toggle( 'liveDenoise', 'Live denoise' ),
				toggle( 'aiDenoise', 'AI denoise (OIDN)' ),
				when( s => s.aiDenoise, slider( 'denoiseEvery', 'Denoise every', 16, 256, 16, v => `${ v } spp` ) ),
				when( s => s.aiDenoise && ! viewer.aiDenoiser.available,
					el( 'p', { class: 'muted', style: 'text-align:left;margin:4px 0 0' }, 'AI denoise needs a browser with WebGPU; using the built-in filter instead.' ) ),
				el( 'p', { class: 'muted', style: 'text-align:left;margin:6px 0 0' }, 'Physically based global illumination, soft shadows, reflections and refraction. Converges while the camera is still.' ),
			),
		),
		section( 'Image',
			select( 'toneMapping', 'Tone mapping', [ [ 'neutral', 'Khronos Neutral' ], [ 'agx', 'AgX' ], [ 'aces', 'ACES Filmic' ], [ 'linear', 'Linear' ] ] ),
			select( 'resolution', 'Resolution', [ [ 0.5, '50%' ], [ 0.75, '75%' ], [ 1, '100%' ] ] ),
		),
		section( 'Real-time effects',
			toggle( 'ao', 'Ambient occlusion' ),
			when( s => s.ao, slider( 'aoIntensity', 'AO strength', 0, 6, 0.1, fixed( 1 ) ) ),
			toggle( 'bloom', 'Bloom' ),
			when( s => s.bloom, slider( 'bloomIntensity', 'Bloom strength', 0, 3, 0.05, fixed( 2 ) ) ),
			toggle( 'vignette', 'Vignette' ),
		),
		el( 'button', { class: 'ghost', onclick: () => {

			update( { ...DEFAULTS, hdri: viewer.settings.hdri.startsWith( 'custom:' ) ? DEFAULTS.hdri : viewer.settings.hdri } );
			toast( 'Settings reset' );

		} }, 'Reset all settings' ),
	],
	Model: () => {

		const i = viewer.modelInfo;
		const n = v => v.toLocaleString();
		return [
			section( 'Inspect',
				segmented( 'viewMode', [ [ 'final', 'Final' ], [ 'clay', 'Clay' ], [ 'normals', 'Normals' ], [ 'wireframe', 'Wire' ] ] ),
			),
			i && section( 'Statistics', el( 'dl', { class: 'stats' },
				el( 'dt', {}, 'Format' ), el( 'dd', {}, i.format ),
				el( 'dt', {}, 'Triangles' ), el( 'dd', {}, n( i.triangles ) ),
				el( 'dt', {}, 'Vertices' ), el( 'dd', {}, n( i.vertices ) ),
				el( 'dt', {}, 'Meshes' ), el( 'dd', {}, n( i.meshes ) ),
				el( 'dt', {}, 'Materials' ), el( 'dd', {}, n( i.materials ) ),
				el( 'dt', {}, 'Textures' ), el( 'dd', {}, n( i.textures ) ),
				el( 'dt', {}, 'Animations' ), el( 'dd', {}, n( i.animations ) ),
				el( 'dt', {}, 'Dimensions' ), el( 'dd', {}, [ i.size.x, i.size.y, i.size.z ].map( v => +v.toPrecision( 3 ) ).join( ' × ' ) ),
			) ),
			section( 'File',
				el( 'button', { class: 'ghost', onclick: actions.open }, 'Open model…' ),
				el( 'button', { class: 'ghost', onclick: actions.models }, 'Browse sample models' ),
			),
		];

	},
};

let currentTab = 'Lighting';
function renderTab() {

	const tabs = $( '.tabs' );
	tabs.replaceChildren( ...Object.keys( TABS ).map( name => el( 'button', {
		role: 'tab',
		'aria-selected': name === currentTab,
		onclick: () => {

			currentTab = name;
			renderTab();

		},
	}, name ) ) );
	syncers.length = 0;
	$( '.panel-body' ).replaceChildren( ...TABS[ currentTab ]().filter( Boolean ) );
	sync();

}

function sync() {

	for ( const s of syncers ) s();
	document.querySelectorAll( '[data-toggle]' ).forEach( b => b.setAttribute( 'aria-pressed', !! viewer.settings[ b.dataset.toggle ] ) );
	$( '[data-action="settings"]' ).setAttribute( 'aria-pressed', $( '#panel' ).classList.contains( 'open' ) );
	document.querySelectorAll( '#mode-switch [data-mode]' ).forEach( b => b.setAttribute( 'aria-checked', b.dataset.mode === viewer.renderMode ) );

}

renderTab();

// ---------------------------------------------------------------- animation bar

const PLAY = '<svg viewBox="0 0 24 24"><path d="M7 5v14l12-7z" fill="currentColor"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24"><path d="M8 5v14M16 5v14" stroke-width="3"/></svg>';

function setupAnimationBar() {

	const bar = $( '#anim-bar' );
	bar.hidden = ! viewer.clips.length;
	$( '#anim-clip' ).replaceChildren( ...viewer.clips.map( ( c, i ) => el( 'option', { value: i }, c.name || `Clip ${ i + 1 }` ) ) );
	$( '#anim-clip' ).hidden = viewer.clips.length < 2;
	updateAnimationBar();

}

function updateAnimationBar() {

	$( '#anim-play' ).innerHTML = viewer.animPlaying ? PAUSE : PLAY;
	const a = viewer.action;
	if ( ! a ) return;
	const d = a.getClip().duration || 1;
	const t = a.time % d;
	$( '#anim-scrub' ).value = t / d;
	$( '#anim-time' ).textContent = `${ t.toFixed( 1 ) }s`;

}

viewer.addEventListener( 'animation', updateAnimationBar );
viewer.addEventListener( 'animtime', updateAnimationBar );
$( '#anim-play' ).addEventListener( 'click', () => viewer.setAnimationPlaying( ! viewer.animPlaying ) );
$( '#anim-clip' ).addEventListener( 'change', e => viewer.playClip( Number( e.target.value ) ) );
$( '#anim-scrub' ).addEventListener( 'input', e => {

	viewer.setAnimationPlaying( false );
	viewer.seekAnimation( Number( e.target.value ) );
	updateAnimationBar();

} );

// ---------------------------------------------------------------- render status

let ptBuilding = false;
viewer.addEventListener( 'ptstatus', e => ptBuilding = e.detail.building );

setInterval( () => {

	const s = viewer.settings;
	const status = $( '#status' );
	let state = 'raster', text = s.pathTracing ? 'Moving · path tracing resumes when still' : 'Real-time';
	if ( s.viewMode !== 'final' ) {

		text = `Inspector · ${ s.viewMode[ 0 ].toUpperCase() + s.viewMode.slice( 1 ) }`;

	} else if ( s.pathTracing && ptBuilding ) {

		state = 'building';
		text = 'Preparing path tracer…';

	} else if ( viewer.pathTracingActive ) {

		const n = Math.floor( viewer.samples );
		const ai = s.aiDenoise ? { loading: ' · loading denoiser…', running: ' · denoising…', ready: ' · denoised' }[ viewer.aiDenoiser.status ] ?? '' : '';
		text = 'Starting path tracer…';
		if ( viewer.moving ) {

			state = 'tracing';
			text = 'Path tracing · live';
			$( '#status-progress' ).style.width = '0%';

		} else if ( n >= s.maxSamples ) {

			state = 'done';
			text = `Path traced · ${ s.maxSamples } spp${ ai }`;

		} else if ( n >= 1 ) {

			state = 'tracing';
			text = `Path tracing · ${ n } / ${ s.maxSamples }${ ai }`;
			$( '#status-progress' ).style.width = `${ ( n / s.maxSamples ) * 100 }%`;

		}

	} else if ( s.pathTracing && viewer.animPlaying ) {

		text = 'Real-time · pause animation to path trace';

	}

	status.dataset.state = state;
	$( '#status-text' ).textContent = text;

}, 200 );

// ---------------------------------------------------------------- keyboard

window.addEventListener( 'keydown', e => {

	if ( e.target.closest?.( 'input, select, textarea' ) || e.ctrlKey || e.metaKey || e.altKey ) return;
	const k = e.key.toLowerCase();
	const map = {
		p: actions.pathtrace, r: actions.rotate, f: actions.fullscreen, s: actions.screenshot,
		m: actions.models, o: actions.open, 0: actions.frame, tab: actions.settings,
		'?': () => openSheet( '#help' ),
		escape: () => {

			closeSheets();
			$( '#panel' ).classList.remove( 'open' );
			sync();

		},
		' ': () => viewer.setAnimationPlaying( ! viewer.animPlaying ),
		1: () => update( { viewMode: 'final' } ),
		2: () => update( { viewMode: 'clay' } ),
		3: () => update( { viewMode: 'normals' } ),
		4: () => update( { viewMode: 'wireframe' } ),
	};
	if ( map[ k ] ) {

		e.preventDefault();
		map[ k ]();

	}

} );

// ---------------------------------------------------------------- boot

const initialModel = params.get( 'model' );
if ( initialModel ) load( p => loadFromUrl( initialModel, viewer.renderer, p ), 'Loading model' );
else loadSample( SAMPLES[ 0 ] );
