# threejs-path-trace

A photorealistic 3D model viewer that runs entirely in the browser. It has no backend, and your files never leave the tab.

- **Real-time while you interact.** A WebGL2 PBR rasterizer with image-based lighting, N8AO ambient occlusion, bloom, AgX/ACES/Neutral tone mapping and SMAA.
- **Path traced when you stop.** [three-gpu-pathtracer](https://github.com/gkjohnson/three-gpu-pathtracer) progressively converges to a physically based image with global illumination, soft shadows, reflections, refraction, volumes, clearcoat, sheen and depth of field. It fades in after about 120 ms of stillness.
- **AI denoised.** On browsers with WebGPU, [Open Image Denoise](https://github.com/RenderKit/oidn) (via [oidn-web](https://github.com/pissang/oidn-web)) cleans the path-traced image at 16 samples and then every 64 (adjustable under Render → Denoise every), guided by albedo and normal buffers. Other browsers fall back to the built-in edge-aware filter.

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
