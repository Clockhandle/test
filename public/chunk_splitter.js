// chunk_splitter.js — cut the surface meshes on screen into N chunks along X, Y or Z.
//
// The planes are spread evenly between the lowest and highest point of the whole mesh group
// (all visible CGAL / Hybrid / Circle Stitch surfaces together, not each mesh on its own):
// N chunks → N + 1 positions from min to max, i.e. N − 1 cutting planes inside. A mesh that
// only spans part of that range simply ends up in fewer chunks.
//
// The cutting itself is the CGAL exe's existing clip (`/api/mesh`, action 'clip_mesh', i.e.
// PMP::clip, which keeps the side a·x+b·y+c·z+d ≤ 0). A split is two clips, with the plane
// and with it flipped. Each mesh is halved at its middle plane and the halves are halved again,
// so N chunks take about log2(N) rounds instead of N, and planes that miss a piece entirely are
// skipped without calling the exe at all.

import * as THREE from 'three';

const AXES = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
const MAX_PARALLEL = 4;      // exe processes running at once

export function setupChunkSplitter(getMeshGroup) {
    const btn = document.getElementById('chunk-btn');
    if (!btn) return;
    btn.addEventListener('click', async () => {
        const axisKey = document.getElementById('chunk-axis')?.value || 'z';
        const count   = Math.floor(Number(document.getElementById('chunk-count')?.value));
        if (!(count >= 2 && count <= 200)) { alert('Số khối phải là số nguyên từ 2 đến 200.'); return; }

        const label = btn.innerText;
        btn.disabled = true;
        btn.innerText = 'Đang chia…';
        try {
            const r = await splitIntoChunks(getMeshGroup(), axisKey, count,
                (done, total) => { btn.innerText = `Đang chia… ${done}/${total}`; });
            if (r) {
                console.log(`[chunk] ${r.inputMeshes} mesh(es) → ${r.outputMeshes} chunk mesh(es) along ${axisKey.toUpperCase()}, `
                          + `${count} chunks of ${r.width.toFixed(3)} m between ${r.min.toFixed(3)} and ${r.max.toFixed(3)}; ${r.exeCalls} exe call(s)`);
                if (r.failures) alert(`${r.failures} lần cắt bị lỗi trong CGAL — các phần đó được giữ nguyên, chưa cắt. Xem console.`);
            }
        } catch (e) {
            alert('Chia khối thất bại: ' + e.message);
        } finally {
            btn.disabled = false;
            btn.innerText = label;
        }
    });
}

// Returns { inputMeshes, outputMeshes, min, max, width, exeCalls, failures } or null if nothing to cut.
export async function splitIntoChunks(meshGroup, axisKey, count, onProgress = () => {}) {
    const n = AXES[axisKey];
    if (!n) throw new Error(`Unknown axis '${axisKey}'`);

    const group = meshGroup?.getObjectByName('CGAL_Meshes');
    const meshes = [];
    group?.children.forEach(o => {
        if (!o.isMesh || !o.userData.rawVertices?.length || !o.userData.rawTriangles?.length) return;
        for (let p = o; p; p = p.parent) if (!p.visible) return;   // hidden Vách / Trụ stay as they are
        meshes.push(o);
    });
    if (!meshes.length) { alert('Không có mesh để chia: hãy dựng bề mặt trước (CGAL Mesh, Hybrid Mesh hoặc Circle Stitch).'); return null; }

    const a = n.indexOf(1);                       // coordinate index along the axis
    let min = Infinity, max = -Infinity;
    for (const m of meshes) for (const v of m.userData.rawVertices) { if (v[a] < min) min = v[a]; if (v[a] > max) max = v[a]; }
    if (!(max > min)) { alert('Mesh không có chiều dày theo trục này.'); return null; }
    const width = (max - min) / count;
    const level = k => min + k * width;           // plane between chunk k-1 and chunk k

    // Rough total for the progress text: each mesh needs at most 2·(chunks it spans − 1) clips.
    let total = 0, done = 0;
    for (const m of meshes) {
        const [lo, hi] = range(m.userData.rawVertices, a);
        const span = Math.min(count, Math.floor((hi - min) / width) + 1) - Math.max(0, Math.floor((lo - min) / width));
        total += 2 * Math.max(0, span - 1);
    }
    const stats = { exeCalls: 0, failures: 0 };
    const limit = limiter(MAX_PARALLEL);
    const clip = (piece, plane) => limit(async () => {
        stats.exeCalls++;
        try { return await clipMesh(piece, plane); }
        finally { onProgress(++done, Math.max(total, done)); }
    });

    // Split one piece covering chunks [lo, hi) — resolves to [{ chunk, V, T }].
    const split = async (piece, lo, hi) => {
        if (!piece.T.length) return [];
        if (hi - lo === 1) return [{ chunk: lo, ...piece }];
        const mid = (lo + hi) >> 1, h = level(mid);
        const [pmin, pmax] = range(piece.V, a);
        if (pmax <= h) return split(piece, lo, mid);        // all below the plane: no cut needed
        if (pmin >= h) return split(piece, mid, hi);
        const below = [...n, -h];                            // keeps v[a] ≤ h
        const above = [...n.map(c => -c), h];                // keeps v[a] ≥ h
        let lower, upper;
        try { [lower, upper] = await Promise.all([clip(piece, below), clip(piece, above)]); }
        catch (e) { console.warn('[chunk] exe call failed:', e.message); }
        // PMP::clip leaves the mesh unchanged when it throws; a "half" that still reaches
        // past the plane is that failure, so keep the piece whole rather than duplicate it.
        const tol = 1e-6 * Math.max(1, Math.abs(h));
        if (!lower || !upper || range(lower.V, a)[1] > h + tol || range(upper.V, a)[0] < h - tol) {
            stats.failures++;
            console.warn(`[chunk] CGAL clip failed at ${'XYZ'[a]} = ${h.toFixed(3)}; piece kept uncut for chunks ${lo + 1}–${hi}`);
            return [{ chunk: lo, ...piece, failed: true }];
        }
        const [l, u] = await Promise.all([split(lower, lo, mid), split(upper, mid, hi)]);
        return l.concat(u);
    };

    const results = await Promise.all(meshes.map(m =>
        split({ V: m.userData.rawVertices, T: m.userData.rawTriangles }, 0, count).then(pieces => ({ mesh: m, pieces }))));

    // Replace each original mesh with its chunks.
    let outputMeshes = 0;
    for (const { mesh, pieces } of results) {
        const kept = pieces.filter(p => p.T.length);
        if (!kept.length) continue;
        for (const p of kept) {
            group.add(makeChunkMesh(mesh, p, axisKey, count));
            outputMeshes++;
        }
        group.remove(mesh);
        mesh.traverse(o => { o.geometry?.dispose(); [].concat(o.material || []).forEach(mt => mt.dispose()); });
    }
    return { inputMeshes: meshes.length, outputMeshes, min, max, width, ...stats };
}

// One exe call: PMP::clip of a raw mesh, keeping plane·(x,y,z,1) ≤ 0.
async function clipMesh({ V, T }, clip_plane) {
    const resp = await fetch('/api/mesh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'clip_mesh', clip_plane, vertices: V, triangles: T }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) throw new Error(data.error || `mesh_gen answered ${resp.status}`);
    const m = data.meshes?.[0];
    return { V: m?.vertices || [], T: m?.triangles || [] };
}

function makeChunkMesh(src, { chunk, V, T, failed }, axisKey, count) {
    const pos = new Float32Array(V.length * 3);
    V.forEach((v, i) => { pos[i * 3] = v[0]; pos[i * 3 + 1] = v[1]; pos[i * 3 + 2] = v[2]; });
    const idx = new Uint32Array(T.length * 3);
    T.forEach((t, i) => { idx[i * 3] = t[0]; idx[i * 3 + 1] = t[1]; idx[i * 3 + 2] = t[2]; });
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setIndex(new THREE.BufferAttribute(idx, 1));
    geom.computeVertexNormals();
    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    // Colour by chunk so the bands read at a glance; a piece that could not be cut is grey.
    const color = failed ? new THREE.Color(0x888888)
                         : new THREE.Color(`hsl(${Math.round((chunk / Math.max(1, count - 1)) * 300)}, 70%, 55%)`);
    const mesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial({
        color, side: THREE.DoubleSide, flatShading: true, roughness: 0.9, metalness: 0.0,
    }));
    const { rawVertices, rawTriangles, hybrid, ...keep } = src.userData;   // via / feature / block names carry over
    mesh.userData = { ...keep, rawVertices: V, rawTriangles: T, chunkAxis: axisKey, chunkIndex: chunk, chunkCount: count };
    mesh.name = `${src.name}_${axisKey.toUpperCase()}${chunk + 1}`;

    const wire = new THREE.LineSegments(new THREE.WireframeGeometry(geom),
        new THREE.LineBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.25 }));
    wire.name = `${mesh.name}_Wire`;
    wire.raycast = () => {};
    if (keep.featureType) wire.userData.featureType = keep.featureType;
    mesh.add(wire);
    return mesh;
}

function range(V, a) {
    let lo = Infinity, hi = -Infinity;
    for (const v of V) { if (v[a] < lo) lo = v[a]; if (v[a] > hi) hi = v[a]; }
    return [lo, hi];
}

// Runs at most `n` of the given async jobs at a time.
function limiter(n) {
    let active = 0;
    const queue = [];
    const next = () => {
        if (active >= n || !queue.length) return;
        active++;
        const { job, ok, fail } = queue.shift();
        job().then(ok, fail).finally(() => { active--; next(); });
    };
    return job => new Promise((ok, fail) => { queue.push({ job, ok, fail }); next(); });
}
