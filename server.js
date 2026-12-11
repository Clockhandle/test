import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createMeshHandler } from './mesh_endpoint.js';
import { createSliceRouter } from './slice_endpoint.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = process.env.PORT || 3001;

// Large JSON bodies — contour sets can run into many MB.
app.use(express.json({ limit: '512mb' }));

// Expose the 'public' directory for standard HTML/JS/CSS
app.use(express.static(path.join(__dirname, 'public')));

// Expose 'node_modules/three' so the browser can import it
app.use(
  '/node_modules/three',
  express.static(path.join(__dirname, 'node_modules', 'three'))
);

// Expose three-mesh-bvh (Required peer dependency)
app.use(
  '/node_modules/three-mesh-bvh',
  express.static(path.join(__dirname, 'node_modules', 'three-mesh-bvh'))
);

// Expose three-bvh-csg
app.use(
  '/node_modules/three-bvh-csg',
  express.static(path.join(__dirname, 'node_modules', 'three-bvh-csg'))
);

// Expose 'node_modules/three' so the browser can import it
app.use(
  '/node_modules/three',
  express.static(path.join(__dirname, 'node_modules', 'three'))
);

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// CGAL mesh generation endpoint. Browser POSTs polylines, gets back vertices+triangles.
app.post('/api/mesh', createMeshHandler(__dirname));

// Slice inbox: web viewer posts slices, the AutoCAD plugin polls and draws them.
app.use('/api/slice', createSliceRouter(__dirname));

app.listen(port, () => {
  console.log(`Vanilla JS Server up at http://localhost:${port}`);
});
