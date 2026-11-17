# threejs-path-trace

A photorealistic 3D model viewer that runs entirely in the browser. It has no backend, and your files never leave the tab.

- **Real-time PBR mode.** A WebGL2 PBR rasterizer with image-based lighting, N8AO ambient occlusion, bloom, AgX/ACES/Neutral tone mapping and SMAA.
- **Path traced when you stop.** [three-gpu-pathtracer](https://github.com/gkjohnson/three-gpu-pathtracer) progressively converges to a physically based image with global illumination, soft shadows, reflections, refraction, volumes, clearcoat, sheen and depth of field.
- **Path traced while you move.** Orbiting shows a live path-traced image instead of a rasterized preview: one sample per frame at a resolution that adapts to hold about 30 fps, cleaned on the GPU every frame by an edge-aware à-trous filter guided by albedo, normals and depth (Render → Live denoise). When the camera stops, the image restarts at full resolution and keeps being filtered as it converges.
- **AI denoised.** On browsers with WebGPU, [Open Image Denoise](https://github.com/RenderKit/oidn) (via [oidn-web](https://github.com/pissang/oidn-web)) refines the still image at 16 samples and then every 64 (adjustable under Render → Denoise every). Other browsers keep the live filter.

## Run

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # dist/index.html: one self-contained file
```

`dist/index.html` has every script and style inlined. You can open it by double-clicking it, or drop it on any static host (GitHub Pages, S3, Netlify).

## Use

- **Drop** files, a folder or a `.zip` anywhere on the page. Supported formats: glTF/GLB (Draco, KTX2, Meshopt), FBX, OBJ+MTL, STL, PLY, DAE, 3MF, USDZ/USD.
- Drop an `.hdr` or `.exr` to use it as the lighting environment.
- `?model=<url>` loads a model from a CORS-enabled URL. `?hdri=<polyhaven id>` picks the environment.
- Double-click focuses on a point and sets the depth-of-field focus. Press `?` to see all shortcuts.

## Network use

The app is static, but it fetches these on demand: HDRIs from Poly Haven, sample models from Khronos, the Draco/Basis decoders from gstatic/jsDelivr, and the denoiser weights (about 1.8 MB) from jsDelivr. Offline, it falls back to the built-in "Neutral room" environment, and models that don't need those decoders still load.
