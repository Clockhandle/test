
import * as THREE from 'three';
// Function to handle the file upload
export async function setupFileInput(onDataLoaded) {
  const fileInput = document.getElementById('json-upload');
  if (!fileInput) return;

  fileInput.addEventListener('change', async (event) => {
    const file = event.target.files[0];
    if (!file) return;

    try {
      const fileText = await file.text();
      const lineSegments = parseMeshJson(JSON.parse(fileText));

      // Pass the nested array of vertices back
      if (onDataLoaded) {
        onDataLoaded(lineSegments);
      }

    } catch (error) {
      console.error('Error reading or parsing the JSON file:', error);
      alert('Invalid JSON file!');
    }
  });
}

// True when the points sit on a circle: every radius within 1% of the mean. Tight on purpose, so
// a closed contour around a pit is not mistaken for one.
function isCircleShape(pts0) {
  // A repeated closing point would pull the centre off and fail the radius check.
  const pts = pts0.length > 1 && pts0[0].x === pts0[pts0.length - 1].x && pts0[0].y === pts0[pts0.length - 1].y ? pts0.slice(0, -1) : pts0;
  if (pts.length < 8) return false;
  const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
  const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
  const radii = pts.map(p => Math.hypot(p.x - cx, p.y - cy));
  const mean = radii.reduce((s, r) => s + r, 0) / radii.length;
  return mean > 0 && radii.every(r => Math.abs(r - mean) / mean <= 0.01);
}

// Turn the exported AutoCAD JSON (array of entities) into line segments: arrays of
// THREE.Vector3 carrying the entity's flags (isBoundary, featureType, …) as properties.
export function parseMeshJson(data) {
      const lineSegments = [];

      data.forEach(meshItem => {
        if (!meshItem.FlattenedVertices) return;

        let currentSegment = [];
        let currentZ = null;

        const isBoundary = meshItem.IsBoundary === true || 
                           meshItem.Type === 'Polyline3d' || 
                           meshItem.Type === '3D Polyline' || 
                           meshItem.Type === 'Boundary';
        const isHole      = meshItem.IsHole      === true;
        const isBreakLine = meshItem.IsBreakLine === true || meshItem.IsBreakline === true;
        // Hybrid mesh stitch region: a closed polyline (the z-stitcher meshes inside it,
        // CGAL outside), or — with StitchZMin/StitchZMax — a Z band of contours to stitch.
        // Its vertices only mark where it is; they never become mesh constraints.
        const isStitchRegion = meshItem.IsStitchRegion === true;
        const stitchZMin = Number.isFinite(meshItem.StitchZMin) ? meshItem.StitchZMin : null;
        const stitchZMax = Number.isFinite(meshItem.StitchZMax) ? meshItem.StitchZMax : null;

        // Vùng giới hạn region blocks are now identified by the explicit boolean
        // flag IsVungGioiHan rather than by string-matching the Type field.
        // When the flag is set, VungName / Name are the grouping keys (via / block).
        const isVungGioiHan = meshItem.IsVungGioiHan === true;
        const viaName   = isVungGioiHan
            ? (meshItem.VungName || null)
            : (meshItem.ViaName  || meshItem.VungName || null);
        let blockName = isVungGioiHan
            ? (meshItem.Name     || null)
            : (meshItem.BlockName || meshItem.Name || null);
        const handle    = meshItem.Handle    || null;  // AutoCAD entity handle (hex, e.g. "2F4A")
        const layer     = meshItem.Layer     || null;  // AutoCAD layer name

        // Normalise Type to derive featureType.
        // For IsVungGioiHan records the Type field IS the surface role ("Vách" / "Trụ").
        // For legacy gioi_han records that used Type="Vùng giới hạn", SurfaceType
        // carries the role — keep the fallback for backward compatibility.
        const rawType        = (meshItem.Type        || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const rawSurfaceType = (meshItem.SurfaceType || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
        const featureType =
            (rawType.includes('vach') || rawSurfaceType.includes('vach')) ? 'vach'
          : (rawType.includes('tru')  || rawSurfaceType.includes('tru'))  ? 'tru'
          : (rawType.includes('be mat') || rawType.includes('bemat'))      ? 'bemat'
          : null;
        const isBemat = featureType === 'bemat';
        // Mine-tunnel skeleton lines (Địa hình lò).
        // Detection: check for 'hinh lo' in the normalised type (the leading 'Đ'
        // is U+0110 and does NOT decompose under NFD, so 'dia hinh lo' never
        // matches — use 'hinh lo' instead), or fall back to the LayerType field
        // which is only present on duong-lo records.
        const isDuongLo = rawType.includes('hinh lo') || !!meshItem.LayerType;
        let duongLoLayer = isDuongLo
            ? (meshItem.LayerType || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
            : null;
        // Loai 2: remap grouping key and layer tokens expected by the mesher.
        const isLoai2      = rawType.includes('loai 2');
        const tietDienName = isLoai2 ? (meshItem.TietDienName || null) : null;
        if (isLoai2) {
            blockName    = meshItem.DuongLoName || blockName;
            // LayerType = new format; SubType = old format
            const sub    = (meshItem.LayerType || meshItem.SubType || '').toLowerCase();
            // TietDien (tunnel outline), Cong (drain trench under the floor) and DuongRay (rail
            // track) are drawn in the tiết diện's local frame; everything else is a route.
            duongLoLayer = { tietdien: 'tiet dien', cong: 'cong', duongray: 'duong ray' }[sub] || 'nen';
        }
        meshItem.FlattenedVertices.forEach(vertex => {
          const x = vertex[0];
          const y = vertex[1];
          const z = vertex[2];

          // ── DEBUG OFFSET (remove when done testing) ──────────────────
          // Shift Trụ 50 units down so Vách and Trụ surfaces are visually
          // separated and easy to verify independently before volume work.
          const debugX = featureType === 'tru' ? x - 0 : x;
          const debugY = featureType === 'tru' ? y - 0 : y;
          const debugZ = featureType === 'tru' ? z - 0 : z;
          // ─────────────────────────────────────────────────────────────
          
          // If the Z value changes, start a new line segment
          // (holes, boundaries, breaklines, bemat, and mine-path lines are 3-D
          // continuous paths that must never be split by Z-layer logic).
          // Vùng giới hạn lines are too: they come as top/bottom (Trên/Chân) pairs of
          // 3-D lines, meshed like Bề mặt so the CDT drops the surface between them.
          if (!isBoundary && !isHole && !isBreakLine && !isBemat && !isVungGioiHan && !isDuongLo && !isStitchRegion && currentZ !== null && currentZ !== z) {
            if (currentSegment.length > 0) {
              currentSegment.isBoundary  = false;
              currentSegment.isBreakLine = isBreakLine;
              currentSegment.isBemat     = isBemat;
              currentSegment.isDuongLo    = isDuongLo;
              currentSegment.duongLoLayer  = duongLoLayer;
              currentSegment.tietDienName  = tietDienName;
              currentSegment.featureType   = featureType;
              currentSegment.blockName     = blockName;
              currentSegment.viaName       = viaName;
              currentSegment.handle        = handle;
              currentSegment.layer         = layer;
              lineSegments.push(currentSegment);
            }
            currentSegment = [];
          }

          currentSegment.push(new THREE.Vector3(debugX, debugY, debugZ));
          currentZ = z;
        });
        
        if (currentSegment.length > 0) {
          // For closed Đứt gãy fault lines (IsClosed:true), the CAD data does not
          // repeat the first vertex — add it explicitly so the cutting wall becomes
          // a closed cylinder for polyline_split instead of an open curtain.
          // Note: 'Đứt gãy' normalises to 'đut gay'; use 'ut gay' to avoid the
          // non-decomposable Đ/đ character.
          const isClosed         = meshItem.IsClosed === true;
          const isDutGay          = rawType.includes('ut gay');
          const isLoai2TietDien   = isLoai2 && ['tiet dien', 'cong', 'duong ray'].includes(duongLoLayer);
          if ((isDutGay || isLoai2TietDien) && isClosed && currentSegment.length >= 2) {
              const first = currentSegment[0];
              currentSegment.push(new THREE.Vector3(first.x, first.y, first.z));
          }
          currentSegment.isBoundary   = isBoundary;
          currentSegment.isHole       = isHole;
          if (isStitchRegion) {
            currentSegment.isStitchRegion = true;
            currentSegment.stitchZMin     = stitchZMin;
            currentSegment.stitchZMax     = stitchZMax;
          }
          // A closed, unflagged polyline that is a true circle (Circle Stitch treats it as a region).
          if (meshItem.IsClosed === true && !isBoundary && !isHole && !isBreakLine && !isStitchRegion && isCircleShape(currentSegment))
            currentSegment.isCircle = true;
          currentSegment.isBreakLine  = isBreakLine;
          currentSegment.isBemat      = isBemat;
          currentSegment.isDuongLo    = isDuongLo;
          currentSegment.duongLoLayer  = duongLoLayer;
          currentSegment.tietDienName  = tietDienName;
          currentSegment.doanName      = meshItem.DoanName || null;
          currentSegment.featureType   = featureType;
          currentSegment.blockName     = blockName;
          currentSegment.viaName       = viaName;
          currentSegment.handle        = handle;
          currentSegment.layer         = layer;
          lineSegments.push(currentSegment);
        }
      });

      // SORT SEGMENTS BY Z-HEIGHT
      // This ensures that layer index 0 is at the bottom and layer 'Max' is at the top,
      // fixing issues where the JSON file stores the layers out of vertical order!
      lineSegments.sort((segmentA, segmentB) => {
        return segmentA[0].z - segmentB[0].z;
      });

      return lineSegments;
}