// duong_lo_mesher.js
// Builds unified 3-D volumetric surface meshes for mine tunnel (đường lò) networks
// using three-bvh-csg to eliminate interior blocking walls at T-junctions.

import * as THREE from 'three';
import { Evaluator, Brush, ADDITION } from 'three-bvh-csg';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function interpAtY(pts, y) {
    for (let i = 0; i < pts.length - 1; i++) {
        const ya = pts[i].y, yb = pts[i + 1].y;
        const lo = Math.min(ya, yb), hi = Math.max(ya, yb);
        if (y >= lo - 1e-6 && y <= hi + 1e-6) {
            const t = Math.abs(yb - ya) < 1e-10 ? 0 : (y - ya) / (yb - ya);
            return new THREE.Vector3(
                pts[i].x + t * (pts[i + 1].x - pts[i].x),
                y,
                pts[i].z + t * (pts[i + 1].z - pts[i].z)
            );
        }
    }
    return null;
}

function circumArc(P1, P2, P3, nSegs = 16) {
    const a  = P2.clone().sub(P1);
    const b  = P3.clone().sub(P1);
    const n  = new THREE.Vector3().crossVectors(a, b);
    const n2 = n.dot(n);

    if (n2 < 1e-12) {
        return Array.from({ length: nSegs + 1 }, (_, i) => P1.clone().lerp(P3, i / nSegs));
    }

    const a2 = a.dot(a), b2 = b.dot(b);
    const center = P1.clone().add(
        new THREE.Vector3().crossVectors(b, n).multiplyScalar(a2)
            .add(new THREE.Vector3().crossVectors(n, a).multiplyScalar(b2))
            .divideScalar(2 * n2)
    );

    const R   = center.distanceTo(P1);
    const u   = P1.clone().sub(center).divideScalar(R);
    const nHat = n.clone().normalize();
    const v   = new THREE.Vector3().crossVectors(nHat, u).normalize();

    const r3 = P3.clone().sub(center);
    let   a3 = Math.atan2(r3.dot(v), r3.dot(u));
    const r2 = P2.clone().sub(center);
    let   a2p = Math.atan2(r2.dot(v), r2.dot(u));

    if (a3 <= 0) a3 += 2 * Math.PI;
    if (a2p <= 0) a2p += 2 * Math.PI;
    if (a2p > a3) a3 -= 2 * Math.PI;

    return Array.from({ length: nSegs + 1 }, (_, i) => {
        const θ = (i / nSegs) * a3;
        return center.clone()
            .add(u.clone().multiplyScalar(R * Math.cos(θ)))
            .add(v.clone().multiplyScalar(R * Math.sin(θ)));
    });
}

function offsetLine(segArr, globalOffset) {
    return segArr.map(p => p.clone().sub(globalOffset));
}

// ── Spatial Junction Detection ────────────────────────────────────────────────

function distToSegmentSq(p, v, w) {
    let l2 = v.distanceToSquared(w);
    if (l2 === 0) return p.distanceToSquared(v);
    let t = ((p.x - v.x) * (w.x - v.x) + (p.y - v.y) * (w.y - v.y) + (p.z - v.z) * (w.z - v.z)) / l2;
    t = Math.max(0, Math.min(1, t));
    let projX = v.x + t * (w.x - v.x);
    let projY = v.y + t * (w.y - v.y);
    let projZ = v.z + t * (w.z - v.z);
    let dx = p.x - projX, dy = p.y - projY, dz = p.z - projZ;
    return dx*dx + dy*dy + dz*dz;
}

/**
 * Checks if a given endpoint touches any other segment in the entire mine network.
 * If it touches > 1 path, it's a junction. If it only touches 1 (itself), it's floating.
 */
function isFloating(pt, allSkeletonPaths) {
    const TOL_SQ = 0.05 * 0.05; // 5cm connection tolerance
    let matchCount = 0;
    
    for (const path of allSkeletonPaths) {
        for (let i = 0; i < path.length - 1; i++) {
            if (distToSegmentSq(pt, path[i], path[i+1]) < TOL_SQ) {
                matchCount++;
                break; // Only count each path once
            }
        }
    }
    return matchCount <= 1; 
}

// ── Multi-Material Splitter (Dynamic Caps & Floors) ───────────────────────────

function splitMaterials(geom, isStartFloating, isEndFloating, startPt, endPt) {
    if (!geom.index) {
        const pos = geom.attributes.position;
        const count = pos.count;
        const indices = new Array(count);
        for (let i = 0; i < count; i++) indices[i] = i;
        geom.setIndex(indices);
    }

    const pos = geom.attributes.position;
    const oldIdx = geom.index.array;
    const oldGroups = geom.groups;
    
    const newIndices = [];
    const newGroups = [];
    
    const cap0Indices = [];  // Floating caps (Invisible)
    const cap1Indices = [];  // Junction caps (Solid wall)
    const wallIndices = [];  // Sides
    const floorIndices = []; // Floor
    const trenchIndices = []; // Cống trench cut into the floor (kept as its own group)
    
    const vA = new THREE.Vector3(), vB = new THREE.Vector3(), vC = new THREE.Vector3();
    const ab = new THREE.Vector3(), ac = new THREE.Vector3(), faceNormal = new THREE.Vector3();
    
    for (const g of oldGroups) {
        if (g.materialIndex === 0) { // Caps
            for (let i = g.start; i < g.start + g.count; i += 3) {
                const a = oldIdx[i], b = oldIdx[i+1], c = oldIdx[i+2];
                vA.fromBufferAttribute(pos, a);
                vB.fromBufferAttribute(pos, b);
                vC.fromBufferAttribute(pos, c);
                
                // Determine if this cap triangle is at the start or end of the tunnel
                const centroid = new THREE.Vector3().addVectors(vA, vB).add(vC).divideScalar(3);
                const distStart = centroid.distanceToSquared(startPt);
                const distEnd = centroid.distanceToSquared(endPt);
                
                const floating = distStart < distEnd ? isStartFloating : isEndFloating;
                
                if (floating) cap0Indices.push(a, b, c);
                else cap1Indices.push(a, b, c);
            }
        } else if (g.materialIndex === 3) { // Trench
            for (let i = g.start; i < g.start + g.count; i++) trenchIndices.push(oldIdx[i]);
        } else { // Sides
            for (let i = g.start; i < g.start + g.count; i += 3) {
                const a = oldIdx[i], b = oldIdx[i+1], c = oldIdx[i+2];
                vA.fromBufferAttribute(pos, a);
                vB.fromBufferAttribute(pos, b);
                vC.fromBufferAttribute(pos, c);
                
                ab.subVectors(vB, vA);
                ac.subVectors(vC, vA);
                faceNormal.crossVectors(ab, ac).normalize();
                
                if (faceNormal.z < -0.5) floorIndices.push(a, b, c);
                else wallIndices.push(a, b, c);
            }
        }
    }
    
    // Group 0: Invisible Caps
    if (cap0Indices.length > 0) {
        const start = newIndices.length;
        newIndices.push(...cap0Indices);
        newGroups.push({ start, count: cap0Indices.length, materialIndex: 0 });
    }
    // Group 1: Solid Walls + Junction Caps
    if (wallIndices.length > 0 || cap1Indices.length > 0) {
        const start = newIndices.length;
        newIndices.push(...wallIndices, ...cap1Indices);
        newGroups.push({ start, count: wallIndices.length + cap1Indices.length, materialIndex: 1 });
    }
    // Group 2: Floor
    if (floorIndices.length > 0) {
        const start = newIndices.length;
        newIndices.push(...floorIndices);
        newGroups.push({ start, count: floorIndices.length, materialIndex: 2 });
    }
    // Group 3: Cống trench
    if (trenchIndices.length > 0) {
        const start = newIndices.length;
        newIndices.push(...trenchIndices);
        newGroups.push({ start, count: trenchIndices.length, materialIndex: 3 });
    }

    geom.setIndex(newIndices);
    geom.groups = newGroups;
}

// ── Loai 1: Watertight Solid Builder ────────────────────────────────────────

function createClosedSolidGeometry(rings) {
    if (rings.length < 2 || rings[0].length < 3) return null;

    const numRows = rings.length;
    const cols = rings[0].length;
    const vertices = [];
    const indices = [];
    const uvs = [];

    for (let r = 0; r < numRows; r++) {
        for (let c = 0; c < cols; c++) {
            const p = rings[r][c];
            vertices.push(p.x, p.y, p.z);
            uvs.push(0, 0); 
        }
    }

    for (let r = 0; r < numRows - 1; r++) {
        for (let c = 0; c < cols; c++) {
            const nextC = (c + 1) % cols;
            const a = r * cols + c;
            const b = r * cols + nextC;
            const cIdx = (r + 1) * cols + nextC;
            const d = (r + 1) * cols + c;

            indices.push(a, b, cIdx);
            indices.push(a, cIdx, d);
        }
    }

    for (let c = 1; c < cols - 1; c++) {
        indices.push(0, c, c + 1); 
    }
    const lastRowBase = (numRows - 1) * cols;
    for (let c = 1; c < cols - 1; c++) {
        indices.push(lastRowBase, lastRowBase + c + 1, lastRowBase + c); 
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(vertices), 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(uvs), 2));
    geom.setIndex(new THREE.BufferAttribute(new Uint32Array(indices), 1));
    geom.computeVertexNormals();
    
    if (geom.attributes.position.count === 0 || geom.index.count === 0) return null;

    const quadIndices = (numRows - 1) * cols * 6;
    const capIndices = (cols - 2) * 3 * 2; 
    geom.addGroup(0, quadIndices, 1); 
    geom.addGroup(quadIndices, capIndices, 0); 

    return geom;
}

function generateLoai1Geometry(nocLine, bienL, bienR, nenLine, wallHeight, allPaths, materials, ARC_SEGS = 14) {
    const yLo = Math.max(
        Math.min(...nocLine.map(p => p.y)),
        Math.min(...bienL.map(p => p.y)),
        Math.min(...bienR.map(p => p.y)),
        ...(nenLine ? [Math.min(...nenLine.map(p => p.y))] : [])
    );
    const yHi = Math.min(
        Math.max(...nocLine.map(p => p.y)),
        Math.max(...bienL.map(p => p.y)),
        Math.max(...bienR.map(p => p.y)),
        ...(nenLine ? [Math.max(...nenLine.map(p => p.y))] : [])
    );
    if (yLo >= yHi) return null;

    const stationYs = nocLine.map(p => p.y).filter(y => y >= yLo && y <= yHi);
    if (stationYs.length < 2) return null;

    const rings = [];
    for (const y of stationYs) {
        const pNoc = interpAtY(nocLine, y);
        const pBL  = interpAtY(bienL, y);
        const pBR  = interpAtY(bienR, y);
        if (!pNoc || !pBL || !pBR) continue;

        const pNoc_top = new THREE.Vector3(pNoc.x, y, pNoc.z + wallHeight);
        const pBL_top  = new THREE.Vector3(pBL.x, y, pBL.z + wallHeight);
        const pBR_top  = new THREE.Vector3(pBR.x, y, pBR.z + wallHeight);

        const archPts = circumArc(pBL_top, pNoc_top, pBR_top, ARC_SEGS);
        const wallRPts = wallHeight > 0 ? [pBR.clone()] : [];
        const floorPts = [];
        if (nenLine) {
            const pN = interpAtY(nenLine, y);
            floorPts.push(pN ? pN : pBL.clone().lerp(pBR, 0.5));
        }
        floorPts.push(pBL.clone());

        const ring = [...archPts, ...wallRPts, ...floorPts];
        rings.push(ring);
    }

    let geom = createClosedSolidGeometry(rings);
    if (!geom) return null;
    geom = mergeVertices(geom);
    geom.computeVertexNormals();

    const startPt = interpAtY(nocLine, stationYs[0]);
    const endPt = interpAtY(nocLine, stationYs[stationYs.length - 1]);
    
    const isStartF = isFloating(startPt, allPaths);
    const isEndF = isFloating(endPt, allPaths);
    
    splitMaterials(geom, isStartF, isEndF, startPt, endPt);
    
    const brush = new Brush(geom, materials);
    brush.updateMatrixWorld();
    return brush;
}

// ── Loai 2: Extrusion Generators ────────────────────────────────────────────

const PROFILE_TOL  = 0.01;   // m — tiết diện outline points closer than this to the simplified outline are dropped
const MAX_TURN_DEG = 30;     // a bend sharper than this is rounded into several rings so they cannot fold
const Z_SPIKE      = 10;     // m — a route vertex this far above/below both neighbours is reported as suspect

// Douglas–Peucker on an open 2-D polyline ([x, y] pairs); keeps both ends.
function simplifyOpen(P, tol) {
    if (P.length < 3) return P;
    const [a, b] = [P[0], P[P.length - 1]];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    let worst = 0, k = 0;
    for (let i = 1; i < P.length - 1; i++) {
        const d = L === 0 ? Math.hypot(P[i][0] - a[0], P[i][1] - a[1])
            : Math.abs((b[0] - a[0]) * (a[1] - P[i][1]) - (a[0] - P[i][0]) * (b[1] - a[1])) / L;
        if (d > worst) { worst = d; k = i; }
    }
    if (worst <= tol) return [a, b];
    return [...simplifyOpen(P.slice(0, k + 1), tol).slice(0, -1), ...simplifyOpen(P.slice(k), tol)];
}

// Closed outline: split at the point farthest from the first, simplify both halves.
function simplifyClosed(P, tol) {
    let f = 0, fd = 0;
    P.forEach((p, i) => { const d = Math.hypot(p[0] - P[0][0], p[1] - P[0][1]); if (d > fd) { fd = d; f = i; } });
    const A = simplifyOpen(P.slice(0, f + 1), tol);
    const B = simplifyOpen([...P.slice(f), P[0]], tol);
    return [...A.slice(0, -1), ...B.slice(0, -1)];
}

// Closed local-frame polyline → [x, y] pairs without the repeated closing point.
function outlinePoints(seg) {
    const pts = seg.map(p => [p.x, p.y]);
    const first = pts[0], last = pts[pts.length - 1];
    if (pts.length > 1 && Math.abs(first[0] - last[0]) < 1e-4 && Math.abs(first[1] - last[1]) < 1e-4) pts.pop();
    return pts;
}

// The frame a tiết diện and its Cống / DuongRay are drawn in: centre x, floor y and drawing unit.
// Tiết diện drawn in decimetres (a tunnel wider than 20 units) are scaled to metres.
function sectionFrame(td) {
    const pts = outlinePoints(td);
    const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
    const width = Math.max(...xs) - Math.min(...xs);
    const scale = width > 20 ? 0.1 : 1;
    if (scale !== 1)
        console.log(`[DuongLo] tiết diện "${td.tietDienName}" is ${width.toFixed(1)} units wide — read as decimetres (× 0.1)`);
    return { cx: (Math.min(...xs) + Math.max(...xs)) / 2, cy: Math.min(...ys), scale };
}

// Cut a Cống (drain trench) into the tunnel outline's floor: the trench's top corners sit on the
// floor line, so the floor edge they lie on is replaced by floor → down the trench → floor.
// Both outlines are in the tiết diện's raw frame. Returns null if the trench doesn't fit.
function insertTrench(outline, trench, floorY) {
    // CAD snapping isn't exact (td2's Cống top is 0.0017 units under its floor), so a corner
    // counts as on the floor within 2 % of the trench's depth, and is then snapped onto it.
    const depth = floorY - Math.min(...trench.map(p => p[1]));
    const tol = Math.max(1e-3, 0.02 * depth);
    const onFloor = trench.map((p, i) => Math.abs(p[1] - floorY) < tol ? i : -1).filter(i => i >= 0);
    if (onFloor.length !== 2) return null;
    trench = trench.map((p, i) => onFloor.includes(i) ? [p[0], floorY] : p);
    let [ia, ib] = onFloor;
    if (trench[ia][0] > trench[ib][0]) [ia, ib] = [ib, ia];               // ia = left corner
    // the way round the trench from left to right corner that goes below the floor
    const walk = step => { const out = [trench[ia]]; for (let i = ia; i !== ib;) { i = (i + step + trench.length) % trench.length; out.push(trench[i]); } return out; };
    const path = [walk(1), walk(-1)].find(p => p.slice(1, -1).some(q => q[1] < floorY - tol) && p.slice(1, -1).every(q => q[1] < floorY + tol));
    if (!path) return null;
    const xa = trench[ia][0], xb = trench[ib][0];
    for (let i = 0; i < outline.length; i++) {
        const P = outline[i], Q = outline[(i + 1) % outline.length];
        if (Math.abs(P[1] - floorY) > tol || Math.abs(Q[1] - floorY) > tol) continue;
        if (Math.min(P[0], Q[0]) > xa + tol || Math.max(P[0], Q[0]) < xb - tol) continue;
        const notch = P[0] < Q[0] ? path : [...path].reverse();
        return [...outline.slice(0, i + 1), ...notch, ...outline.slice(i + 1)];
    }
    return null;
}

// Tiết diện polyline → CCW outline centred on x, floor at y = 0 (the route is the floor line).
// `frame` places Cống / DuongRay outlines in their tiết diện's frame; `trench` (raw Cống points)
// is cut into the floor, and its edges are marked so they can get their own material.
function buildProfile(td, { frame = sectionFrame(td), trench = null } = {}) {
    let pts = outlinePoints(td);
    if (trench) {
        const cut = insertTrench(pts, trench, frame.cy);
        if (cut) pts = cut;
        else console.warn(`[DuongLo] Cống of "${td.tietDienName}" does not sit on the tiết diện's floor — trench skipped`);
    }
    const { cx, cy, scale } = frame;
    pts = simplifyClosed(pts.map(([x, y]) => [(x - cx) * scale, (y - cy) * scale]), PROFILE_TOL);
    let contour = pts.map(([x, y]) => new THREE.Vector2(x, y));
    if (THREE.ShapeUtils.isClockWise(contour)) contour = contour.reverse();
    // an edge below the floor line belongs to the trench
    const trenchEdge = contour.map((p, j) => trench !== null && (p.y + contour[(j + 1) % contour.length].y) / 2 < -1e-4);
    // how far the outline reaches from the route: sets how much a sharp bend must be rounded
    const extent = Math.max(...contour.map(p => Math.max(Math.abs(p.x), Math.abs(p.y))));
    return { contour, extent, trenchEdge, faces: THREE.ShapeUtils.triangulateShape(contour, []) };
}

// Replace each bend sharper than MAX_TURN_DEG by a circular arc sampled every ≤ MAX_TURN_DEG.
// The arc's radius is just over how far the outline reaches from the route, so rings on the
// inside of the bend cannot cross (unless the legs are too short to fit it).
function roundSharpBends(P, extent) {
    const maxTurn = MAX_TURN_DEG * Math.PI / 180;
    const out = [P[0]];
    for (let i = 1; i < P.length - 1; i++) {
        const tIn = P[i].clone().sub(P[i - 1]), tOut = P[i + 1].clone().sub(P[i]);
        const legIn = tIn.length(), legOut = tOut.length();
        tIn.normalize(); tOut.normalize();
        const turn = Math.acos(THREE.MathUtils.clamp(tIn.dot(tOut), -1, 1));
        if (turn <= maxTurn || turn > Math.PI - 1e-3) { out.push(P[i]); continue; }
        const d = Math.min(extent * 1.05 * Math.tan(turn / 2), 0.45 * legIn, 0.45 * legOut);
        const r = d / Math.tan(turn / 2);
        const A = P[i].clone().addScaledVector(tIn, -d);
        const w = tOut.clone().addScaledVector(tIn, -tIn.dot(tOut)).normalize(); // towards the arc centre
        const C = A.clone().addScaledVector(w, r);
        const k = Math.ceil(turn / maxTurn);
        for (let s = 0; s <= k; s++) {
            const phi = turn * s / k;
            out.push(C.clone().addScaledVector(w, -r * Math.cos(phi)).addScaledVector(tIn, r * Math.sin(phi)));
        }
    }
    out.push(P[P.length - 1]);
    return out;
}

// Sweep the outline along the route: one ring per route point, in the plane bisecting the bend
// and stretched across the bend (a mitre), so straight runs between route points stay exact
// prisms of the tiết diện. Rings are oriented with x level (Z-up), y towards the roof.
function sweepProfile(route, profile) {
    const { contour, faces } = profile;
    const N = contour.length, R = route.length;
    const Z = new THREE.Vector3(0, 0, 1);
    const pos = new Float32Array(R * N * 3);
    let lastN = new THREE.Vector3(1, 0, 0);
    for (let r = 0; r < R; r++) {
        const tIn  = r > 0     ? route[r].clone().sub(route[r - 1]).normalize() : null;
        const tOut = r < R - 1 ? route[r + 1].clone().sub(route[r]).normalize() : null;
        const m = (tIn && tOut ? tIn.clone().add(tOut) : (tIn || tOut).clone()).normalize();
        let n = new THREE.Vector3().crossVectors(Z, m);
        n = n.lengthSq() < 1e-10 ? lastN.clone() : n.normalize();
        lastN = n;
        const b = new THREE.Vector3().crossVectors(m, n).normalize();
        // mitre: stretch by 1/cos(θ/2) along the bend direction inside the ring plane
        let k = null, stretch = 0;
        if (tIn && tOut) {
            const bend = tOut.clone().sub(tIn);
            bend.addScaledVector(m, -bend.dot(m));
            if (bend.lengthSq() > 1e-12) {
                k = bend.normalize();
                stretch = 1 / Math.max(Math.cos(Math.acos(THREE.MathUtils.clamp(tIn.dot(tOut), -1, 1)) / 2), 0.2) - 1;
            }
        }
        for (let j = 0; j < N; j++) {
            const o = n.clone().multiplyScalar(contour[j].x).addScaledVector(b, contour[j].y);
            if (k) o.addScaledVector(k, o.dot(k) * stretch);
            const p = route[r].clone().add(o);
            pos.set([p.x, p.y, p.z], (r * N + j) * 3);
        }
    }
    // walls (outward for a CCW outline), then trench walls, then the two end caps
    const walls = [], trench = [];
    for (let r = 0; r < R - 1; r++)
        for (let j = 0; j < N; j++) {
            const a = r * N + j, b = r * N + (j + 1) % N, c = (r + 1) * N + (j + 1) % N, d = (r + 1) * N + j;
            (profile.trenchEdge?.[j] ? trench : walls).push(a, b, c, a, c, d);
        }
    const index = [...walls, ...trench];
    const wallCount = index.length;
    const area2 = ([i, j, l]) => (contour[j].x - contour[i].x) * (contour[l].y - contour[i].y)
                              - (contour[l].x - contour[i].x) * (contour[j].y - contour[i].y);
    for (const f of faces) {
        const ccw = area2(f) > 0 ? f : [f[0], f[2], f[1]];          // faces +route direction
        index.push(ccw[0], ccw[2], ccw[1]);                          // start cap faces back
        const e = (R - 1) * N;
        index.push(e + ccw[0], e + ccw[1], e + ccw[2]);              // end cap faces forward
    }
    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geom.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(R * N * 2), 2));
    geom.setIndex(index);
    geom.addGroup(0, walls.length, 1);
    if (trench.length) geom.addGroup(walls.length, trench.length, 3);
    geom.addGroup(wallCount, index.length - wallCount, 0);
    geom.computeVertexNormals();
    return geom;
}

// Route vertices far above or below both neighbours, reached by steep legs: almost always a typo.
function reportZSpikes(seg, route, offset) {
    for (let i = 1; i < route.length - 1; i++) {
        const dzIn = route[i].z - route[i - 1].z, dzOut = route[i + 1].z - route[i].z;
        if (Math.sign(dzIn) === Math.sign(dzOut) || Math.min(Math.abs(dzIn), Math.abs(dzOut)) < Z_SPIKE) continue;
        const p = route[i].clone().add(offset);
        console.warn(`[DuongLo] ${seg.doanName || seg.handle}: vertex ${i} (${p.x.toFixed(2)}, ${p.y.toFixed(2)}, z ${p.z.toFixed(2)}) ` +
            `is ${Math.abs(dzIn).toFixed(1)} m / ${Math.abs(dzOut).toFixed(1)} m off its neighbours — check the Z value`);
    }
}

// ── Junctions (prototype) ───────────────────────────────────────────────────
// A route end that lands inside another route of the same đường lò is a junction: the joining
// branch is cut back by a clearance so its rails and Cống stop at the host's wall, its shell
// carries on to the junction point without the trench, and connector pieces join the branch's
// tracks and trench into the host's (a simplified turnout and a drain inlet).
let junctionsEnabled = true;
export function setDuongLoJunctions(on) { junctionsEnabled = on; }

const JUNCTION_TOUCH = 0.1;     // m — a route end this close to another route joins it
const JUNCTION_MARGIN = 0.3;    // m — extra cut-back beyond the host's wall
const TOP_OVERLAP = 0.05;       // m — trench connectors reach this far above the floor to fuse

const polyCum = pts => pts.reduce((c, p, i) => (c.push(i ? c[i - 1] + p.distanceTo(pts[i - 1]) : 0), c), []);
function pointAt(pts, cum, s) {
    s = THREE.MathUtils.clamp(s, 0, cum[cum.length - 1]);
    let i = 1; while (i < pts.length - 1 && cum[i] < s) i++;
    const t = (s - cum[i - 1]) / ((cum[i] - cum[i - 1]) || 1);
    return { p: pts[i - 1].clone().lerp(pts[i], t), t: pts[i].clone().sub(pts[i - 1]).normalize() };
}
function closestOn(pts, cum, q) {
    let best = { d: Infinity, s: 0 };
    for (let i = 1; i < pts.length; i++) {
        const c = new THREE.Vector3(); new THREE.Line3(pts[i - 1], pts[i]).closestPointToPoint(q, true, c);
        const d = c.distanceTo(q);
        if (d < best.d) best = { d, s: cum[i - 1] + c.distanceTo(pts[i - 1]) };
    }
    return best;
}
function cutPoly(pts, cum, s0, s1) {
    const out = [pointAt(pts, cum, s0).p];
    for (let i = 0; i < pts.length; i++) if (cum[i] > s0 + 1e-6 && cum[i] < s1 - 1e-6) out.push(pts[i].clone());
    out.push(pointAt(pts, cum, s1).p);
    return out;
}
// Level side axis of a ring with forward direction d — the same frame sweepProfile uses.
const sideAxis = d => { const n = new THREE.Vector3(0, 0, 1).cross(d); return n.lengthSq() < 1e-10 ? new THREE.Vector3(1, 0, 0) : n.normalize(); };
function bezier(A, dA, B, dB, n = 16) {
    const k = A.distanceTo(B) * 0.4;
    const C1 = A.clone().addScaledVector(dA, k), C2 = B.clone().addScaledVector(dB, -k);
    return Array.from({ length: n + 1 }, (_, i) => {
        const t = i / n, u = 1 - t;
        return A.clone().multiplyScalar(u * u * u).addScaledVector(C1, 3 * u * u * t).addScaledVector(C2, 3 * u * t * t).addScaledVector(B, t * t * t);
    });
}
// A profile from a ready CCW contour (Vector2[]), shifted sideways by -dx.
function makeProfile(contour, { dx = 0, trenchEdge = false } = {}) {
    const c = contour.map(p => new THREE.Vector2(p.x - dx, p.y));
    return { contour: c, extent: Math.max(...c.map(p => Math.max(Math.abs(p.x), Math.abs(p.y)))),
             trenchEdge: c.map(() => trenchEdge), faces: THREE.ShapeUtils.triangulateShape(c, []) };
}
const centreX = contour => (Math.min(...contour.map(p => p.x)) + Math.max(...contour.map(p => p.x))) / 2;

// Everything drawn for one tiết diện: the shell with and without its trench, each rail track
// (profile centred on the track, plus the track's offset), and the trench on its own.
function buildSection(td, congSeg, railSegs) {
    const frame = sectionFrame(td);
    const shell = buildProfile(td, { frame, trench: congSeg ? outlinePoints(congSeg) : null });
    const plain = buildProfile(td, { frame });
    const tracks = railSegs.map(s => {
        const p = buildProfile(s, { frame }), x = centreX(p.contour);
        return { x, profile: makeProfile(p.contour, { dx: x }) };
    });
    let trench = null;
    if (congSeg) {
        // the trench as its own volume, reaching TOP_OVERLAP above the floor so it fuses with the
        // shell without sharing a face: `inPlace` sits where it is drawn (swept along the tunnel
        // route); `connector` is centred on the trench and 4 % narrower / 2 % shallower, so where it
        // runs into a trench its walls never coincide with that trench's walls
        const raw = buildProfile(congSeg, { frame }).contour.map(p => new THREE.Vector2(p.x, p.y > -1e-3 ? TOP_OVERLAP : p.y));
        const x = centreX(raw);
        const slim = raw.map(p => new THREE.Vector2(x + (p.x - x) * 0.96, p.y > 0 ? p.y : p.y * 0.98));
        trench = { x, inPlace: makeProfile(raw, { trenchEdge: true }), connector: makeProfile(slim, { dx: x, trenchEdge: true }) };
    }
    return { shell, plain, tracks, trench, halfWidth: Math.max(...plain.contour.map(p => Math.abs(p.x))) };
}

// Returns { brushes, rails }: tunnel brushes for the CSG union, and rail-track geometries
// (solid, inside the tunnel) that are drawn as they are.
function generateLoai2Geometries(nenSegs, tietDienSegs, materials, globalOffset, allPaths, congSegs = [], railSegs = []) {
    const brushes = [], rails = [];
    if (!nenSegs.length || !tietDienSegs.length) return { brushes, rails };

    const sections = new Map();
    let fallbackName = null;
    for (const td of tietDienSegs) {
        sections.set(td.tietDienName, buildSection(td,
            congSegs.find(c => c.tietDienName === td.tietDienName),
            railSegs.filter(s => s.tietDienName === td.tietDienName)));
        if (fallbackName === null) fallbackName = td.tietDienName;
    }
    for (const s of [...congSegs, ...railSegs])
        if (!sections.has(s.tietDienName))
            console.warn(`[DuongLo] ${s.duongLoLayer === 'cong' ? 'Cống' : 'Đường ray'} "${s.tietDienName}" has no tiết diện of that name — not drawn`);

    // routes in mesh space
    const routes = [];
    for (const nenSeg of nenSegs) {
        if (nenSeg.length < 2) continue;
        let sec = sections.get(nenSeg.tietDienName);
        if (!sec) {
            console.warn(`[DuongLo] ${nenSeg.doanName || nenSeg.handle}: tiết diện "${nenSeg.tietDienName}" is not in the file — drawn with "${fallbackName}" instead`);
            sec = sections.get(fallbackName);
        }
        const pts = nenSeg.map(p => new THREE.Vector3(p.x, p.y, p.z).sub(globalOffset))
            .filter((p, i, a) => i === 0 || p.distanceToSquared(a[i - 1]) > 1e-12);
        if (pts.length < 2) continue;
        reportZSpikes(nenSeg, pts, globalOffset);
        routes.push({ sec, pts, cum: polyCum(pts), name: nenSeg.doanName || nenSeg.handle, cut: [0, 0], join: [null, null] });
    }

    // junctions: an end inside another route (not near its ends, which would be a continuation)
    if (junctionsEnabled) for (const r of routes) {
        const L = r.cum[r.cum.length - 1];
        [0, 1].forEach(e => {
            const q = e ? r.pts[r.pts.length - 1] : r.pts[0];
            let best = null;
            for (const h of routes) {
                if (h === r) continue;
                const c = closestOn(h.pts, h.cum, q), Lh = h.cum[h.cum.length - 1];
                if (c.d < JUNCTION_TOUCH && c.s > 0.5 && c.s < Lh - 0.5 && (!best || c.d < best.d)) best = { host: h, s: c.s, d: c.d };
            }
            if (!best) return;
            const toJ = e ? pointAt(r.pts, r.cum, L).t : pointAt(r.pts, r.cum, 0).t.negate();
            const tH = pointAt(best.host.pts, best.host.cum, best.s).t;
            // cut back until the whole branch width is outside the host's walls
            const sin = Math.max(toJ.clone().cross(tH).length(), 0.3), cos = Math.abs(toJ.dot(tH));
            r.cut[e] = Math.min((best.host.sec.halfWidth + r.sec.halfWidth * cos) / sin + JUNCTION_MARGIN, 0.45 * L);
            r.join[e] = { ...best, toJ };
        });
    }
    const joins = routes.flatMap(r => r.join.filter(Boolean).map(j => `${r.name} → ${j.host.name}`));
    if (joins.length) console.log(`[DuongLo] ${joins.length} junction(s): ${joins.join(', ')}`);

    const addBrush = (route, profile, floatStart, floatEnd) => {
        const geom = sweepProfile(route, profile);
        splitMaterials(geom, floatStart, floatEnd, route[0], route[route.length - 1]);
        const brush = new Brush(geom, materials);
        brush.updateMatrixWorld();
        brushes.push(brush);
    };

    for (const r of routes) {
        const L = r.cum[r.cum.length - 1];
        const s0 = r.cut[0], s1 = L - r.cut[1];
        const floatStart = r.join[0] ? false : isFloating(r.pts[0], allPaths);
        const floatEnd = r.join[1] ? false : isFloating(r.pts[r.pts.length - 1], allPaths);
        const trimmed = roundSharpBends(cutPoly(r.pts, r.cum, s0, s1), r.sec.shell.extent);
        if (!r.join[0] && !r.join[1]) {
            addBrush(trimmed, r.sec.shell, floatStart, floatEnd);          // no junction: as before
        } else {
            // a joining branch: one trench-free shell all the way to the junction point(s), and
            // its trench as a separate volume that stops where the branch is cut back
            addBrush(roundSharpBends(r.pts, r.sec.plain.extent), r.sec.plain, floatStart, floatEnd);
            if (r.sec.trench) addBrush(trimmed, r.sec.trench.inPlace, false, false);
        }
        // rails follow exactly the same rings as the tunnel they sit in
        for (const t of r.sec.tracks) rails.push(sweepProfile(trimmed, t.profile));

        [0, 1].forEach(e => {
            const j = r.join[e];
            if (!j) return;

            // where the trimmed branch stops, in the branch's own ring frame
            const at = pointAt(r.pts, r.cum, e ? s1 : s0);
            const n = sideAxis(at.t);
            const host = j.host, Lh = host.cum[host.cum.length - 1];
            const hostAt = s => { const a = pointAt(host.pts, host.cum, s); return { ...a, n: sideAxis(a.t) }; };
            const h0 = hostAt(j.s);
            const sgn = j.toJ.dot(h0.t) >= 0 ? 1 : -1;      // merge the way the branch is heading

            // rails: each branch track curves into the nearest host track (a simplified turnout)
            for (const t of r.sec.tracks) {
                if (!host.sec.tracks.length) break;
                const A = at.p.clone().addScaledVector(n, t.x);
                const trackPt = (h, k) => h.p.clone().addScaledVector(h.n, k.x);
                const ht = host.sec.tracks.reduce((b, k) => trackPt(h0, k).distanceTo(A) < trackPt(h0, b).distanceTo(A) ? k : b);
                const hb = hostAt(THREE.MathUtils.clamp(j.s + sgn * Math.max(6, 1.5 * A.distanceTo(h0.p)), 0, Lh));
                rails.push(sweepProfile(bezier(A, j.toJ, trackPt(hb, ht), hb.t.clone().multiplyScalar(sgn)), t.profile));
            }
            // Cống: a short drain from the end of the branch trench into the host trench
            if (r.sec.trench && host.sec.trench) {
                const A = at.p.clone().addScaledVector(n, r.sec.trench.x).addScaledVector(j.toJ, -0.2);
                const hb = hostAt(THREE.MathUtils.clamp(j.s + sgn * Math.max(2, 1.2 * A.distanceTo(h0.p)), 0, Lh));
                const dB = hb.t.clone().multiplyScalar(sgn);
                const B = hb.p.clone().addScaledVector(hb.n, host.sec.trench.x).addScaledVector(dB, 0.2);
                addBrush(bezier(A, j.toJ, B, dB), r.sec.trench.connector, false, false);
            }
        });
    }

    return { brushes, rails };
}

// ── Entry point ───────────────────────────────────────────────────────────────

export function buildDuongLoMesh(rawDataSegments, meshGroup, wallHeight = 0) {
    // Origin for the tunnel meshes: a point on a route (tiết diện / Cống / DuongRay are in a local
    // drawing frame), so vertex positions stay small and keep their precision in Float32.
    const LOCAL_FRAME = ['tiet dien', 'cong', 'duong ray'];
    let globalOffset = null;
    for (const seg of rawDataSegments) {
        if (!seg.isDuongLo || LOCAL_FRAME.includes(seg.duongLoLayer)) continue;
        if (!globalOffset && seg.length) globalOffset = seg[0].clone();
    }
    if (!globalOffset) globalOffset = new THREE.Vector3(0, 0, 0);

    const tunnels = new Map(); 
    for (const seg of rawDataSegments) {
        if (!seg.isDuongLo) continue;
        const name = seg.blockName || '__default__';
        if (!tunnels.has(name)) tunnels.set(name, { nen: [], noc: [], bien: [], tietDien: [], cong: [], duongRay: [] });
        const t     = tunnels.get(name);
        const layer = seg.duongLoLayer || '';

        if      (layer === 'nen')       t.nen.push(seg);
        else if (layer === 'noc')       t.noc.push(seg);
        else if (layer === 'bien')      t.bien.push(seg);
        else if (layer === 'tiet dien') t.tietDien.push(seg);
        else if (layer === 'cong')      t.cong.push(seg);
        else if (layer === 'duong ray') t.duongRay.push(seg);
    }
    
    // ── Pre-calculate Network Skeletons ──
    const allSkeletonPaths = [];
    for (const [tunnelName, { nen, noc, bien, tietDien }] of tunnels) {
        if (tietDien.length > 0) {
            for (const nenSeg of nen) {
                if (nenSeg.length < 2) continue;
                allSkeletonPaths.push(nenSeg.map(p => new THREE.Vector3(p.x, p.y, p.z).sub(globalOffset)));
            }
        } else if (noc.length > 0 && bien.length >= 2) {
            allSkeletonPaths.push(offsetLine(noc[0], globalOffset));
        }
    }

    const old = meshGroup.getObjectByName('DuongLo_Meshes');
    if (old) {
        old.traverse(o => {
            if (o.geometry) o.geometry.dispose();
            if (o.material) [].concat(o.material).forEach(m => m.dispose());   // tunnel meshes use a material array
        });
        meshGroup.remove(old);
    }
    const grp = new THREE.Group();
    grp.name = 'DuongLo_Meshes';
    meshGroup.add(grp);

    const evaluator = new Evaluator();
    evaluator.useGroups = true;
    // The legacy splitter uses a fixed 1e-10 epsilon and gives up ("Coplanar clip not handled")
    // on near-coplanar faces from Float32 rounding at junctions. CDT uses scale-relative tolerances.
    evaluator.useCDTClipping = true;

    // ── Material slots: 0 hidden caps, 1 walls, 2 floor, 3 Cống trench ──
    const capMaterial = new THREE.MeshBasicMaterial({ visible: false });
    const wallMaterial = new THREE.MeshBasicMaterial({ color: 0x4488cc, side: THREE.DoubleSide });
    const floorMaterial = new THREE.MeshBasicMaterial({ color: 0xc89060, side: THREE.DoubleSide });
    const trenchMaterial = new THREE.MeshBasicMaterial({ color: 0x3f6b4a, side: THREE.DoubleSide });
    const materials = [capMaterial, wallMaterial, floorMaterial, trenchMaterial];
    const railMaterial = new THREE.MeshBasicMaterial({ color: 0x9aa1a8 });
    const railEdgeMaterial = new THREE.LineBasicMaterial({ color: 0x2b2f33 });

    const allBrushes = [], allRails = [];

    for (const [tunnelName, { nen, noc, bien, tietDien, cong, duongRay }] of tunnels) {
        if (tietDien.length > 0) {
            if (!nen.length) continue;
            const { brushes, rails } = generateLoai2Geometries(nen, tietDien, materials, globalOffset, allSkeletonPaths, cong, duongRay);
            allBrushes.push(...brushes);
            allRails.push(...rails);
            
        } else if (noc.length > 0 && bien.length >= 2) {
            const sorted = [...bien].sort((A, B) => {
                const ax = A.reduce((s, p) => s + p.x, 0) / A.length;
                const bx = B.reduce((s, p) => s + p.x, 0) / B.length;
                return ax - bx;
            });
            const nocLine = offsetLine(noc[0], globalOffset);
            const bienL   = offsetLine(sorted[0], globalOffset);
            const bienR   = offsetLine(sorted[sorted.length - 1], globalOffset);
            const nenLine = nen.length > 0 ? offsetLine(nen[0], globalOffset) : null;

            const brush = generateLoai1Geometry(nocLine, bienL, bienR, nenLine, wallHeight, allSkeletonPaths, materials);
            if (brush) allBrushes.push(brush);
        }
    }

    if (allBrushes.length === 0) return;

    // Union only branches that touch: group them by overlapping bounding boxes, and merge each
    // group in an order where every branch overlaps what is already merged. Branches that touch
    // nothing skip CSG entirely. A branch whose union fails is kept as its own piece.
    const boxes = allBrushes.map(b => { b.geometry.computeBoundingBox(); return b.geometry.boundingBox.clone().expandByScalar(0.1); });
    const touching = allBrushes.map((_, i) => allBrushes.map((_, j) => j).filter(j => j !== i && boxes[i].intersectsBox(boxes[j])));
    const seen = new Set(), pieces = [];
    for (let s = 0; s < allBrushes.length; s++) {
        if (seen.has(s)) continue;
        const order = [s]; seen.add(s);
        for (let q = 0; q < order.length; q++)
            for (const j of touching[order[q]]) if (!seen.has(j)) { seen.add(j); order.push(j); }
        let merged = allBrushes[order[0]];
        for (const i of order.slice(1)) {
            try {
                merged = evaluator.evaluate(merged, allBrushes[i], ADDITION);
            } catch (err) {
                console.warn(`[CSG Union] Failed merging branch ${i}; keeping it as a separate piece:`, err);
                pieces.push(allBrushes[i]);
            }
        }
        pieces.push(merged);
    }
    console.log(`[DuongLo CSG] ${allBrushes.length} branches → ${pieces.length} piece(s)`);

    pieces.forEach((piece, k) => {
        // CSG output repeats each corner for every triangle; share them. The materials are unlit,
        // so normals and UVs are dropped first, and only positions decide what is shared.
        let geom = piece.geometry;
        // the CSG result numbers its groups by its own material list (in the order it met them);
        // map them back to our slots so caps / walls / floor / trench keep their materials
        if (Array.isArray(piece.material) && piece.material !== materials)
            geom.groups.forEach(g => { g.materialIndex = Math.max(0, materials.indexOf(piece.material[g.materialIndex])); });
        geom.deleteAttribute('normal');
        geom.deleteAttribute('uv');
        geom = mergeVertices(geom);
        const mesh = new THREE.Mesh(geom, materials);
        mesh.name = k === 0 ? 'DuongLo_Unified_CSG_Mesh' : `DuongLo_Unified_CSG_Mesh_${k}`;
        mesh.position.copy(globalOffset);
        mesh.updateMatrixWorld(true);
        grp.add(mesh);
    });

    // Rail tracks: solid steel inside the tunnel, not part of the union. Outlined edges show the
    // rail and sleeper shape, since the unlit material alone draws a flat silhouette.
    allRails.forEach((geom, k) => {
        geom.clearGroups();
        const mesh = new THREE.Mesh(geom, railMaterial);
        mesh.name = `DuongLo_Rail_${k}`;
        mesh.position.copy(globalOffset);
        mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geom, 30), railEdgeMaterial));
        mesh.updateMatrixWorld(true);
        grp.add(mesh);
    });
    if (allRails.length) console.log(`[DuongLo] ${allRails.length} rail track(s) drawn`);
    applySeeThrough(grp);
}

// See-through tunnel walls, so the rails and the Cống trench inside can be seen from outside.
let seeThrough = false;
function applySeeThrough(grp) {
    grp.traverse(o => {
        if (!o.isMesh || !Array.isArray(o.material)) return;          // tunnel meshes only, not rails
        o.material.forEach((m, i) => {
            if (i === 0) return;                                       // hidden caps stay hidden
            m.transparent = seeThrough;
            m.opacity = seeThrough ? 0.3 : 1;
            m.depthWrite = !seeThrough;
            m.needsUpdate = true;
        });
    });
}
export function setDuongLoSeeThrough(meshGroup, on) {
    seeThrough = on;
    const grp = meshGroup.getObjectByName('DuongLo_Meshes');
    if (grp) applySeeThrough(grp);
}