import { defineConfig } from 'vite';
import { viteSingleFile } from 'vite-plugin-singlefile';

// `npm run build` emits dist/index.html with every script and style inlined,
// so the viewer runs by double-clicking the file or from any static host.
export default defineConfig( {
	base: './',
	plugins: [ viteSingleFile() ],
	build: {
		target: 'es2022',
		chunkSizeWarningLimit: 4000,
	},
} );
