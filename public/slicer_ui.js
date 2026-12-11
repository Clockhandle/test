// slicer_ui.js — CGAL PMP::Slicer front-end
//
// buildSlice()   → sends CDT input + slice params to /api/mesh, returns slice JSON
// renderSlices() → draws the polylines in the Three.js scene
// exportDxf()    → generates and downloads a layered DXF file

import * as THREE from 'three';

// ── axis mapping ──────────────────────────────────────────────────────────────
export const AXIS_MAP = {
    'z+': [0, 0,  1],
    'z-': [0, 0, -1],
    'x+': [1, 0,  0],
    'x-': [-1, 0, 0],
    'y+': [0,  1, 0],
    'y-': [0, -1, 0],
};

// ── buildSlice ────────────────────────────────────────────────────────────────
// Slices the surface meshes that are on screen (CGAL / Hybrid / Circle Stitch results, after
// any edits; hidden Vách / Trụ are skipped) with parallel planes n·p = level, levels at whole
// multiples of `step`. It used to re-mesh every loaded line in one mesh_gen request, which
// handed contours to the wrong surface when Vách and Trụ overlap and so cut a surface that
// was never shown.
// Returns { ok, axis, step, num_slices, slices: [{ level, num_polylines, polylines }] }.
export async function buildSlice(meshGroup, opts = {}) {
    const { axis = [0, 0, 1], step = 5.0 } = opts;
    const len = Math.hypot(...axis);
    if (!(step > 0) || !(len > 0)) { alert('Slice needs a step above 0 and an axis.'); return null; }
    const n = axis.map(c => c / len);

    const meshes = [];
    meshGroup?.getObjectByName('CGAL_Meshes')?.traverse(o => {
        if (!o.isMesh || !o.userData.rawVertices) return;
        for (let p = o; p; p = p.parent) if (!p.visible) return;
        meshes.push({ V: o.userData.rawVertices, T: o.userData.rawTriangles });
    });
    if (!meshes.length) { alert('Nothing to slice: build a surface first (CGAL Mesh, Hybrid Mesh or Circle Stitch).'); return null; }

    let dmin = Infinity, dmax = -Infinity;
    for (const m of meshes) for (const v of m.V) { const d = n[0] * v[0] + n[1] * v[1] + n[2] * v[2]; if (d < dmin) dmin = d; if (d > dmax) dmax = d; }

    const slices = [];
    for (let k = Math.ceil(dmin / step - 1e-9); k * step <= dmax + 1e-9; k++) {
        const level = k * step;
        const polylines = meshes.flatMap(m => sliceMesh(m, n, level));
        if (polylines.length) slices.push({ level, num_polylines: polylines.length, polylines });
    }
    console.log(`[slicer] ${slices.length} slice level(s), axis=(${n.map(c => c.toFixed(3))}), step=${step}, ${meshes.length} surface(s)`);
    return { ok: true, action_mode: 'slice', axis: n, step, num_slices: slices.length, slices };
}

// One plane through one triangle mesh → polylines. A vertex exactly on the plane counts as
// below it, so a plane at a contour's level gives back that contour; crossing points are named
// by the mesh edge (or vertex) they lie on, so neighbouring triangles join up exactly.
function sliceMesh({ V, T }, n, level) {
    const d = V.map(v => n[0] * v[0] + n[1] * v[1] + n[2] * v[2] - level);
    const pts = new Map(), adj = new Map();
    const point = (i, j) => {                       // crossing on edge i–j (d[i] <= 0 < d[j])
        if (d[i] === 0) { const k = 'v' + i; if (!pts.has(k)) pts.set(k, V[i]); return k; }
        const k = i < j ? `${i}_${j}` : `${j}_${i}`;
        if (!pts.has(k)) { const s = d[i] / (d[i] - d[j]); pts.set(k, V[i].map((c, a) => c + s * (V[j][a] - c))); }
        return k;
    };
    const link = (a, b) => { (adj.get(a) || adj.set(a, []).get(a)).push(b); (adj.get(b) || adj.set(b, []).get(b)).push(a); };
    for (const t of T) {
        const ends = [];
        for (let e = 0; e < 3; e++) {
            const i = t[e], j = t[(e + 1) % 3];
            if ((d[i] > 0) !== (d[j] > 0)) ends.push(d[i] > 0 ? point(j, i) : point(i, j));
        }
        if (ends.length === 2 && ends[0] !== ends[1]) link(ends[0], ends[1]);
    }
    // Walk the segment graph into polylines: open chains from their ends first, then loops.
    const used = new Set(), segKey = (a, b) => a < b ? a + '|' + b : b + '|' + a, out = [];
    const walk = start => {
        const line = [start];
        for (let cur = start; ;) {
            const next = (adj.get(cur) || []).find(x => !used.has(segKey(cur, x)));
            if (next === undefined) break;
            used.add(segKey(cur, next)); line.push(next); cur = next;
        }
        if (line.length > 1) out.push(line.map(k => pts.get(k)));
    };
    for (const [k, nb] of adj) if (nb.length === 1) walk(k);
    for (const [k, nb] of adj) if (nb.some(x => !used.has(segKey(k, x)))) walk(k);
    return out;
}

// ── renderSlices ──────────────────────────────────────────────────────────────
// Draws the slice polylines as coloured Three.js Line objects in a dedicated
// 'Slice_Lines' group inside meshGroup. Replaces any previous slice render.
export function renderSlices(sliceData, meshGroup) {
    // Dispose old group.
    let grp = meshGroup.getObjectByName('Slice_Lines');
    if (grp) {
        grp.traverse(o => {
            if (o.geometry) o.geometry.dispose();
            if (o.material)  o.material.dispose();
        });
        meshGroup.remove(grp);
    }

    grp = new THREE.Group();
    grp.name = 'Slice_Lines';
    meshGroup.add(grp);

    const slices = sliceData.slices || [];
    const total  = slices.reduce((s, sl) => s + sl.polylines.length, 0) || 1;
    let idx = 0;

    for (const slice of slices) {
        const hue   = (idx / total) * 360;
        const color = new THREE.Color(`hsl(${Math.floor(hue)}, 100%, 65%)`);
        const mat   = new THREE.LineBasicMaterial({ color, depthTest: false });

        for (const poly of slice.polylines) {
            if (poly.length < 2) { idx++; continue; }
            const buf = new Float32Array(poly.length * 3);
            for (let i = 0; i < poly.length; i++) {
                buf[i * 3]     = poly[i][0];
                buf[i * 3 + 1] = poly[i][1];
                buf[i * 3 + 2] = poly[i][2];
            }
            const geom = new THREE.BufferGeometry();
            geom.setAttribute('position', new THREE.BufferAttribute(buf, 3));
            grp.add(new THREE.Line(geom, mat));
            idx++;
        }
    }

    console.log(`[slicer] rendered ${idx} polyline(s) in scene`);
    return grp;
}

// ── exportCadJson ─────────────────────────────────────────────────────────────
// Saves the slice polylines as a .json file for the MineTerra AutoCAD plugin's MTSLICE
// command ("Nhập lát cắt" in the Quản lý dữ liệu panel), which draws them as 3D polylines
// straight into the open map drawing. Unlike exportDxf below, the points are NOT projected
// to 2D: they stay in the surveyed world coordinates the contours came from (the vertices
// on rawVertices are untouched input coordinates; meshGroup's centring offset is only a
// scene transform), so they land exactly on the map — for X and Y slices as well as Z.
export function exportCadJson(sliceData, opts = {}) {
    const { axisKey = 'z+', filename = `slice_${axisKey}.json` } = opts;
    const out = buildCadSlicePayload(sliceData, axisKey);
    if (!out) { alert('No slice data to export.'); return; }
    const nPolys = out.Slices.reduce((n, s) => n + s.Polylines.length, 0);

    const blob = new Blob([JSON.stringify(out)], { type: 'application/json' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    console.log(`[slicer] CAD JSON exported: ${filename} — ${out.Slices.length} levels, ${nPolys} polylines`);
}

// ── sendSliceToCad ────────────────────────────────────────────────────────────
// Posts the same payload to this server's slice inbox (POST /api/slice). The MineTerra
// AutoCAD plugin polls that inbox and draws each new slice into the open map drawing,
// so no file has to be saved and picked. Resolves to the server's reply
// ({ ok, id, levels, polylines }); throws on a network or server error.
export async function sendSliceToCad(sliceData, opts = {}) {
    const { axisKey = 'z+' } = opts;
    const out = buildCadSlicePayload(sliceData, axisKey);
    if (!out) throw new Error('No slice data to send.');
    const res = await fetch('/api/slice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(out),
    });
    const reply = await res.json().catch(() => ({}));
    if (!res.ok || !reply.ok) throw new Error(reply.error || `server answered ${res.status}`);
    console.log(`[slicer] sent to CAD inbox: #${reply.id} — ${reply.levels} levels, ${reply.polylines} polylines`);
    return reply;
}

// The MineTerraSlice payload both of the above send; null when there is nothing to send.
export function buildCadSlicePayload(sliceData, axisKey = 'z+') {
    const slices = sliceData?.slices;
    if (!slices || slices.length === 0) return null;

    const r = v => Math.round(v * 1e4) / 1e4;   // 0.1 mm is plenty and keeps the file small
    return {
        Format: 'MineTerraSlice',
        Version: 1,
        AxisKey: axisKey,                               // 'x+', 'y-', 'z+', …
        Axis: sliceData.axis,                           // unit normal of the cutting planes
        Step: sliceData.step,
        Slices: slices.map(s => ({
            Level: s.level,                             // plane: Axis · p = Level
            Polylines: s.polylines
                .filter(p => p.length >= 2)
                .map(p => p.map(([x, y, z]) => [r(x), r(y), r(z)])),
        })),
    };
}

// ── exportDxf ─────────────────────────────────────────────────────────────────
// Generates an AutoCAD R12 (AC1009) DXF and triggers a browser download.
// R12 is the most universally compatible format — every AutoCAD version reads it.
//
// Projection rules (3D → 2D):
//   dominant axis = Z  → keep X, Y   (plan view)
//   dominant axis = X  → keep Y, Z   (side elevation)
//   dominant axis = Y  → keep X, Z   (front elevation)
//
// Layers: Contour_NEG_<N> for negative elevations, Contour_<N> for positive.
// Text:   Z-height label placed at the first vertex of each polyline.
export function exportDxf(sliceData, opts = {}) {
    const { axis = [0, 0, 1], filename = 'contours.dxf' } = opts;

    const slices = sliceData?.slices;
    if (!slices || slices.length === 0) { alert('No slice data to export.'); return; }

    // Determine which coordinate to drop for the 2D projection.
    const absAxis = axis.map(Math.abs);
    const dom = absAxis.indexOf(Math.max(...absAxis)); // 0=X, 1=Y, 2=Z
    const project = pt =>
        dom === 2 ? [pt[0], pt[1]] :
        dom === 0 ? [pt[1], pt[2]] :
                    [pt[0], pt[2]];

    const layerName = level => {
        // Keep one decimal to avoid rounding collisions (e.g. 0.0 vs 0.5 → both "0").
        const s = level.toFixed(1).replace('.', '_').replace('-', 'NEG_');
        return `Contour_${s}`;
    };

    const contourLayers = [...new Set(slices.map(s => layerName(s.level)))];

    // ── HEADER ───────────────────────────────────────────────────────────────
    let dxf = '0\nSECTION\n2\nHEADER\n'
            + '9\n$ACADVER\n1\nAC1009\n'
            + '9\n$INSUNITS\n70\n6\n'   // 6 = metres
            + '0\nENDSEC\n';

    // ── TABLES ───────────────────────────────────────────────────────────────
    // R12 only requires LTYPE and LAYER tables.
    dxf += '0\nSECTION\n2\nTABLES\n';

    // LTYPE table — must include CONTINUOUS
    dxf += '0\nTABLE\n2\nLTYPE\n70\n1\n'
         + '0\nLTYPE\n2\nCONTINUOUS\n70\n64\n3\nSolid line\n72\n65\n73\n0\n40\n0.0\n'
         + '0\nENDTAB\n';

    // LAYER table — layer 0 (required) + contour layers + Labels
    const allLayers = ['0', 'Labels', ...contourLayers];
    dxf += '0\nTABLE\n2\nLAYER\n70\n' + allLayers.length + '\n';
    dxf += '0\nLAYER\n2\n0\n70\n0\n62\n7\n6\nCONTINUOUS\n';
    dxf += '0\nLAYER\n2\nLabels\n70\n0\n62\n3\n6\nCONTINUOUS\n';
    for (const lyr of contourLayers)
        dxf += '0\nLAYER\n2\n' + lyr + '\n70\n0\n62\n7\n6\nCONTINUOUS\n';
    dxf += '0\nENDTAB\n';

    dxf += '0\nENDSEC\n';

    // ── ENTITIES ─────────────────────────────────────────────────────────────
    dxf += '0\nSECTION\n2\nENTITIES\n';

    for (const slice of slices) {
        const lyr    = layerName(slice.level);
        const zLabel = slice.level.toFixed(2);

        for (const poly of slice.polylines) {
            if (poly.length < 2) continue;
            const pts2d = poly.map(project);

            // R12 POLYLINE / VERTEX / SEQEND
            dxf += '0\nPOLYLINE\n8\n' + lyr + '\n66\n1\n70\n0\n';
            for (const [x, y] of pts2d)
                dxf += '0\nVERTEX\n8\n' + lyr + '\n10\n' + x.toFixed(4) + '\n20\n' + y.toFixed(4) + '\n';
            dxf += '0\nSEQEND\n8\n' + lyr + '\n';
        }

        // One TEXT label per slice level — offset in Y by slice index so they don't stack.
        const firstPoly = slice.polylines.find(p => p.length > 0);
        if (firstPoly) {
            const [lx, ly] = project(firstPoly[0]);
            const labelOffset = slices.indexOf(slice) * 3.0; // 3 units apart in Y
            dxf += '0\nTEXT\n8\nLabels\n'
                 + '10\n' + lx.toFixed(4) + '\n'
                 + '20\n' + (ly + labelOffset).toFixed(4) + '\n'
                 + '40\n2.5\n'
                 + '1\nZ=' + zLabel + '\n';
        }
    }

    dxf += '0\nENDSEC\n0\nEOF\n';

    // Trigger download.
    const blob = new Blob([dxf], { type: 'application/octet-stream' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);

    console.log(`[slicer] DXF exported: ${filename} — ${slices.length} levels, ${contourLayers.length} layers`);
}

