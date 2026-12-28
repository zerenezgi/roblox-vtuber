import * as THREE from 'three';

export interface MeshIsland {
  id: number;
  triCount: number;
  geometry: THREE.BufferGeometry;
  box: THREE.Box3;
  center: THREE.Vector3;
  size: THREE.Vector3;
}

class UnionFind {
  private readonly parent: Int32Array;
  private readonly rank: Uint8Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    this.rank = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      this.parent[i] = i;
    }
  }

  public find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) {
      root = this.parent[root];
    }
    let cur = x;
    while (this.parent[cur] !== root) {
      const next = this.parent[cur];
      this.parent[cur] = root;
      cur = next;
    }
    return root;
  }

  public union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra] < this.rank[rb]) {
      this.parent[ra] = rb;
    } else if (this.rank[ra] > this.rank[rb]) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra]++;
    }
  }
}

/**
 * Splits a BufferGeometry into disconnected 3D mesh islands by clustering triangles
 * that share quantized vertex positions. Islands are sorted by triangle count descending
 * so `islands[0]` is normally the main head base.
 */
export function splitGeometryIntoIslands(
  geometry: THREE.BufferGeometry,
  quantizeScale = 10000
): MeshIsland[] {
  const nonIndexed = geometry.index !== null ? geometry.toNonIndexed() : geometry;
  const posAttr = nonIndexed.getAttribute('position');
  if (!posAttr || posAttr.count < 3) {
    if (nonIndexed !== geometry) nonIndexed.dispose();
    return [];
  }

  const normAttr = nonIndexed.getAttribute('normal');
  const uvAttr = nonIndexed.getAttribute('uv');
  const triCount = Math.floor(posAttr.count / 3);
  const uf = new UnionFind(triCount);
  const vertToFirstTri = new Map<string, number>();

  for (let t = 0; t < triCount; t++) {
    const base = t * 3;
    for (let k = 0; k < 3; k++) {
      const vi = base + k;
      const key = `${Math.round(posAttr.getX(vi) * quantizeScale)},${Math.round(posAttr.getY(vi) * quantizeScale)},${Math.round(posAttr.getZ(vi) * quantizeScale)}`;
      const existing = vertToFirstTri.get(key);
      if (existing === undefined) {
        vertToFirstTri.set(key, t);
      } else {
        uf.union(existing, t);
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (let t = 0; t < triCount; t++) {
    const root = uf.find(t);
    let list = groups.get(root);
    if (!list) {
      list = [];
      groups.set(root, list);
    }
    list.push(t);
  }

  const islands: MeshIsland[] = [];
  for (const tris of groups.values()) {
    const vCount = tris.length * 3;
    const positions = new Float32Array(vCount * 3);
    const normals = normAttr ? new Float32Array(vCount * 3) : null;
    const uvs = uvAttr ? new Float32Array(vCount * 2) : null;

    let outV = 0;
    for (let i = 0; i < tris.length; i++) {
      const srcBase = tris[i] * 3;
      for (let k = 0; k < 3; k++) {
        const si = srcBase + k;
        positions[outV * 3] = posAttr.getX(si);
        positions[outV * 3 + 1] = posAttr.getY(si);
        positions[outV * 3 + 2] = posAttr.getZ(si);
        if (normals && normAttr) {
          normals[outV * 3] = normAttr.getX(si);
          normals[outV * 3 + 1] = normAttr.getY(si);
          normals[outV * 3 + 2] = normAttr.getZ(si);
        }
        if (uvs && uvAttr) {
          uvs[outV * 2] = uvAttr.getX(si);
          uvs[outV * 2 + 1] = uvAttr.getY(si);
        }
        outV++;
      }
    }

    const islandGeo = new THREE.BufferGeometry();
    islandGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    if (normals) {
      islandGeo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    } else {
      islandGeo.computeVertexNormals();
    }
    if (uvs) {
      islandGeo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    }
    islandGeo.computeBoundingBox();
    islandGeo.computeBoundingSphere();

    const box = islandGeo.boundingBox?.clone() ?? new THREE.Box3();
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());

    islands.push({
      id: 0,
      triCount: tris.length,
      geometry: islandGeo,
      box,
      center,
      size,
    });
  }

  if (nonIndexed !== geometry) {
    nonIndexed.dispose();
  }

  islands.sort((a, b) => b.triCount - a.triCount);
  for (let i = 0; i < islands.length; i++) {
    islands[i].id = i;
  }

  return islands;
}
