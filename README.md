# DICOM Viewer

A private, in-browser DICOM viewer for MRI, CT, X-ray and ultrasound, with anonymized export.
Files are read and decoded locally; nothing is uploaded (the production build ships a
Content-Security-Policy with `connect-src 'self'`).

**Not a medical device. Not for diagnostic use.**

## Features

- Open files, folders (hospital CDs) and `.zip` archives; non-DICOM files and `DICOMDIR` are skipped.
- Studies → series grouping, slices ordered by position along the scan axis.
- Transfer syntaxes: implicit/explicit VR little endian, big endian, deflated, RLE, JPEG Baseline,
  JPEG Lossless, JPEG-LS (CharLS WASM) and JPEG 2000 (OpenJPEG WASM). Codecs load on first use.
- Grayscale 8–32 bit (BitsStored masking/sign-extension), MONOCHROME1/2, RGB, YBR, palette color, multi-frame.
- Window/level (drag or presets), zoom, pan, rotate, flip, invert, cine, pinch-zoom.
- Length measurement in mm, value under the cursor (HU for CT), corner overlay that can be hidden.
- MPR: axial/coronal/sagittal reformats from the volume, linked crosshair, shared window/level.
- 3D: WebGL2 ray-marched volume rendering (shaded iso-surface, colour DVR, MIP), crop box, standard views.
- 3D model export: Surface Nets iso-surface in a Web Worker → closed STL/OBJ in patient mm (LPS),
  largest-piece filter, Taubin smoothing, detail control; winding fixed for mirrored geometry.
- Segmentation (MPR): 3D region growing from a click (tolerance, slice-only, leak guard) and AI box
  prompts with LiteMedSAM (ONNX Runtime Web in a worker: WebGPU, or WebAssembly when no hardware GPU),
  propagated slice by slice with a contrast-based stop; volumes in mL, per-segment STL.
- Searchable tag browser including sequences.
- Anonymize & export (DICOM PS3.15 Basic Profile subset): patient name/ID replaced, identifying
  fields removed, all person names emptied, UIDs remapped consistently, dates shifted/removed/kept,
  private tags, curves and overlays removed. Pixel data is copied unchanged; burned-in text is
  flagged, not removed.
- PNG export of the current view (no patient text).
- Built-in synthetic head CT phantom (96 slices, partial-volume edges) for trying it out.

## Develop

```sh
npm install
npm run dev          # http://localhost:5173
npm test             # unit tests (Vitest)
npm run test:e2e     # browser tests (Playwright, dev server)
npm run test:prod    # build, then CSP + SEO checks against the production preview
node scripts/make-images.mjs   # regenerate og-image.png and PNG icons (after a build)
```

### LiteMedSAM model

`public/models/litemedsam/{encoder,decoder}.onnx` are exported from the official checkpoint
(Apache-2.0, see `NOTICE.txt`) with `scripts/ml/export_litemedsam.py`, which verifies the
checkpoint hash and checks both graphs against PyTorch.

Pushing to `main` deploys to GitHub Pages via `.github/workflows/pages.yml`.
