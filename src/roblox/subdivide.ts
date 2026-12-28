import * as THREE from 'three';

function writeVec3(
  out: Float32Array,
  idx: number,
  x: number,
  y: number,
  z: number
): void {
  const o = idx * 3;
  out[o] = x;
  out[o + 1] = y;
  out[o + 2] = z;
}

function writeVec2(out: Float32Array, idx: number, x: number, y: number): void {
  const o = idx * 2;
  out[o] = x;
  out[o + 1] = y;
}

function subdividePass(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const posAttr = src.getAttribute('position');
  const normAttr = src.getAttribute('normal');
  const uvAttr = src.getAttribute('uv');

  const triCount = Math.floor(posAttr.count / 3);
  const outVerts = triCount * 12;

  const newPos = new Float32Array(outVerts * 3);
  const newNorm = normAttr ? new Float32Array(outVerts * 3) : null;
  const newUv = uvAttr ? new Float32Array(outVerts * 2) : null;

  let w = 0;

  for (let t = 0; t < triCount; t++) {
    const i0 = t * 3;
    const i1 = i0 + 1;
    const i2 = i0 + 2;

    const ax = posAttr.getX(i0);
    const ay = posAttr.getY(i0);
    const az = posAttr.getZ(i0);
    const bx = posAttr.getX(i1);
    const by = posAttr.getY(i1);
    const bz = posAttr.getZ(i1);
    const cx = posAttr.getX(i2);
    const cy = posAttr.getY(i2);
    const cz = posAttr.getZ(i2);

    const abx = (ax + bx) * 0.5;
    const aby = (ay + by) * 0.5;
    const abz = (az + bz) * 0.5;
    const bcx = (bx + cx) * 0.5;
    const bcy = (by + cy) * 0.5;
    const bcz = (bz + cz) * 0.5;
    const cax = (cx + ax) * 0.5;
    const cay = (cy + ay) * 0.5;
    const caz = (cz + az) * 0.5;

    // Tri 1: A, AB, CA
    writeVec3(newPos, w + 0, ax, ay, az);
    writeVec3(newPos, w + 1, abx, aby, abz);
    writeVec3(newPos, w + 2, cax, cay, caz);
    // Tri 2: AB, B, BC
    writeVec3(newPos, w + 3, abx, aby, abz);
    writeVec3(newPos, w + 4, bx, by, bz);
    writeVec3(newPos, w + 5, bcx, bcy, bcz);
    // Tri 3: CA, BC, C
    writeVec3(newPos, w + 6, cax, cay, caz);
    writeVec3(newPos, w + 7, bcx, bcy, bcz);
    writeVec3(newPos, w + 8, cx, cy, cz);
    // Tri 4: AB, BC, CA
    writeVec3(newPos, w + 9, abx, aby, abz);
    writeVec3(newPos, w + 10, bcx, bcy, bcz);
    writeVec3(newPos, w + 11, cax, cay, caz);

    if (normAttr && newNorm) {
      const nax = normAttr.getX(i0);
      const nay = normAttr.getY(i0);
      const naz = normAttr.getZ(i0);
      const nbx = normAttr.getX(i1);
      const nby = normAttr.getY(i1);
      const nbz = normAttr.getZ(i1);
      const ncx = normAttr.getX(i2);
      const ncy = normAttr.getY(i2);
      const ncz = normAttr.getZ(i2);

      let nabx = nax + nbx;
      let naby = nay + nby;
      let nabz = naz + nbz;
      let len = Math.hypot(nabx, naby, nabz) || 1;
      nabx /= len;
      naby /= len;
      nabz /= len;

      let nbcx = nbx + ncx;
      let nbcy = nby + ncy;
      let nbcz = nbz + ncz;
      len = Math.hypot(nbcx, nbcy, nbcz) || 1;
      nbcx /= len;
      nbcy /= len;
      nbcz /= len;

      let ncax = ncx + nax;
      let ncay = ncy + nay;
      let ncaz = ncz + naz;
      len = Math.hypot(ncax, ncay, ncaz) || 1;
      ncax /= len;
      ncay /= len;
      ncaz /= len;

      writeVec3(newNorm, w + 0, nax, nay, naz);
      writeVec3(newNorm, w + 1, nabx, naby, nabz);
      writeVec3(newNorm, w + 2, ncax, ncay, ncaz);

      writeVec3(newNorm, w + 3, nabx, naby, nabz);
      writeVec3(newNorm, w + 4, nbx, nby, nbz);
      writeVec3(newNorm, w + 5, nbcx, nbcy, nbcz);

      writeVec3(newNorm, w + 6, ncax, ncay, ncaz);
      writeVec3(newNorm, w + 7, nbcx, nbcy, nbcz);
      writeVec3(newNorm, w + 8, ncx, ncy, ncz);

      writeVec3(newNorm, w + 9, nabx, naby, nabz);
      writeVec3(newNorm, w + 10, nbcx, nbcy, nbcz);
      writeVec3(newNorm, w + 11, ncax, ncay, ncaz);
    }

    if (uvAttr && newUv) {
      const uax = uvAttr.getX(i0);
      const uay = uvAttr.getY(i0);
      const ubx = uvAttr.getX(i1);
      const uby = uvAttr.getY(i1);
      const ucx = uvAttr.getX(i2);
      const ucy = uvAttr.getY(i2);

      const uabx = (uax + ubx) * 0.5;
      const uaby = (uay + uby) * 0.5;
      const ubcx = (ubx + ucx) * 0.5;
      const ubcy = (uby + ucy) * 0.5;
      const ucax = (ucx + uax) * 0.5;
      const ucay = (ucy + uay) * 0.5;

      writeVec2(newUv, w + 0, uax, uay);
      writeVec2(newUv, w + 1, uabx, uaby);
      writeVec2(newUv, w + 2, ucax, ucay);

      writeVec2(newUv, w + 3, uabx, uaby);
      writeVec2(newUv, w + 4, ubx, uby);
      writeVec2(newUv, w + 5, ubcx, ubcy);

      writeVec2(newUv, w + 6, ucax, ucay);
      writeVec2(newUv, w + 7, ubcx, ubcy);
      writeVec2(newUv, w + 8, ucx, ucy);

      writeVec2(newUv, w + 9, uabx, uaby);
      writeVec2(newUv, w + 10, ubcx, ubcy);
      writeVec2(newUv, w + 11, ucax, ucay);
    }

    w += 12;
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(newPos, 3));
  if (newNorm) {
    out.setAttribute('normal', new THREE.BufferAttribute(newNorm, 3));
  } else {
    out.computeVertexNormals();
  }
  if (newUv) {
    out.setAttribute('uv', new THREE.BufferAttribute(newUv, 2));
  }

  if (src.groups.length > 0) {
    for (const group of src.groups) {
      out.addGroup(group.start * 4, group.count * 4, group.materialIndex);
    }
  }

  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

/**
 * Uniform midpoint subdivision so low/mid-poly Roblox heads deform smoothly
 * without T-junction cracks when morph targets are applied.
 */
export function subdivideGeometry(
  geometry: THREE.BufferGeometry,
  minTriangles = 4000,
  maxPasses = 2
): THREE.BufferGeometry {
  let current = geometry.index ? geometry.toNonIndexed() : geometry.clone();
  const posAttr = current.getAttribute('position');
  if (!posAttr) return current;

  let triCount = Math.floor(posAttr.count / 3);
  let passes = 0;

  while (passes < maxPasses && triCount < minTriangles && triCount * 4 <= 24000) {
    const next = subdividePass(current);
    current.dispose();
    current = next;
    triCount *= 4;
    passes++;
  }

  if (!current.getAttribute('normal')) {
    current.computeVertexNormals();
  }
  current.computeBoundingBox();
  current.computeBoundingSphere();
  return current;
}
