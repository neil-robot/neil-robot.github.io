"""Turn the parts-level .glb that ldraw_to_glb.py makes into the shell the site shows.

    blender -b --factory-startup -P scripts/glb_to_shell.py -- raw/neil-parts.glb site/media/neil-model.glb

The parts-level file names every part and places each one, so anyone who downloads it has the
parts list and the build. The site shows a shell instead:
  - the parts are fused into one closed surface by a voxel remesh, so no part boundaries are
    left in the geometry, and parts hidden inside others (pins, axles, the insides of beams and
    motors) are gone;
  - enclosed hollows, and anything that cannot be seen from outside, are removed;
  - the surface is simplified to about --triangles triangles, and each triangle takes the colour
    of the part surface nearest to it; triangles that straddle a colour border are cut finer
    (--refine times), so that borders follow the parts;
  - the file holds one unnamed node and mesh, one primitive per colour, and no part names,
    numbers, placements or LDraw colour codes; only the CC BY credit to the LDraw authors.

The output keeps the conventions of ldraw_to_glb.py: metres, +Y up, standing on y = 0, 16-bit
positions and 8-bit normals (KHR_mesh_quantization), and 16-bit indices.

Runs inside Blender 4.2 or later (tested with 5.3) (it uses Blender's remesher and decimator, and numpy).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import struct
import sys
import traceback
from pathlib import Path

import bmesh
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

ARRAY_BUFFER, ELEMENT_ARRAY_BUFFER = 34962, 34963
BYTE, SHORT, UNSIGNED_SHORT, FLOAT = 5120, 5122, 5123, 5126
DTYPES = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NORM = {5120: 127.0, 5121: 255.0, 5122: 32767.0, 5123: 65535.0}
WIDTH = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}
CREASE_DEGREES = 50          # sharper than this stays a sharp edge
COPYRIGHT = ("Copyright 2026 the Neil Robot authors. All rights reserved. Made from part shapes in the "
             "LDraw.org Parts Library (https://library.ldraw.org), under CC BY 2.0 and CC BY 4.0, by the "
             "authors in extras.ldraw_authors, which were fused into one surface, remeshed and simplified.")


# ------------------------------------------------------------------- reading the .glb

def read_glb(path: Path) -> tuple[dict, bytes]:
    data = path.read_bytes()
    magic, _, _ = struct.unpack_from("<4sII", data, 0)
    if magic != b"glTF":
        raise SystemExit(f"error: {path} is not a binary glTF")
    offset, gltf, binary = 12, None, b""
    while offset < len(data):
        length, kind = struct.unpack_from("<I4s", data, offset)
        chunk = data[offset + 8:offset + 8 + length]
        if kind == b"JSON":
            gltf = json.loads(chunk)
        elif kind == b"BIN\x00":
            binary = chunk
        offset += 8 + length
    return gltf, binary


def accessor(gltf: dict, binary: bytes, index: int) -> np.ndarray:
    acc = gltf["accessors"][index]
    view = gltf["bufferViews"][acc["bufferView"]]
    dtype = np.dtype(DTYPES[acc["componentType"]])
    width = WIDTH[acc["type"]]
    stride = view.get("byteStride") or dtype.itemsize * width
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    raw = np.frombuffer(binary, dtype=np.uint8, count=stride * (acc["count"] - 1) + dtype.itemsize * width,
                        offset=start)
    rows = np.lib.stride_tricks.as_strided(raw, shape=(acc["count"], dtype.itemsize * width), strides=(stride, 1))
    values = np.ascontiguousarray(rows).view(dtype).reshape(acc["count"], width).astype(np.float64)
    if acc.get("normalized"):
        values = np.maximum(values / NORM[acc["componentType"]], -1.0)
    return values


def node_matrix(node: dict) -> np.ndarray:
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape(4, 4).T
    m = np.eye(4)
    x, y, z, w = node.get("rotation", (0, 0, 0, 1))
    m[:3, :3] = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
                 [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
                 [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
    m[:3, :3] *= np.array(node.get("scale", (1, 1, 1)))
    m[:3, 3] = node.get("translation", (0, 0, 0))
    return m


def colour_key(material: dict) -> tuple:
    """Materials that look the same, such as a one- and a two-sided Black, become one colour."""
    pbr = material.get("pbrMetallicRoughness", {})
    return (tuple(round(v, 5) for v in pbr.get("baseColorFactor", (1, 1, 1, 1))),
            round(pbr.get("metallicFactor", 1.0), 3), round(pbr.get("roughnessFactor", 1.0), 3))


def triangles(gltf: dict, binary: bytes) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[tuple]]:
    """Every triangle the scene draws, in world space: points, triangles, colour per triangle."""
    colours: list[tuple] = []
    colour_of = {}
    for i, m in enumerate(gltf.get("materials", [])):
        key = colour_key(m)
        if key not in colours:
            colours.append(key)
        colour_of[i] = colours.index(key)
    points, tris, tri_colour = [], [], []
    count = 0

    def visit(index: int, parent: np.ndarray) -> None:
        nonlocal count
        node = gltf["nodes"][index]
        world = parent @ node_matrix(node)
        if "mesh" in node:
            for prim in gltf["meshes"][node["mesh"]]["primitives"]:
                if prim.get("mode", 4) != 4 or "indices" not in prim:
                    continue
                p = accessor(gltf, binary, prim["attributes"]["POSITION"])
                p = p @ world[:3, :3].T + world[:3, 3]
                idx = accessor(gltf, binary, prim["indices"]).astype(np.int64).reshape(-1, 3)
                if np.linalg.det(world[:3, :3]) < 0:
                    idx = idx[:, ::-1]
                points.append(p)
                tris.append(idx + count)
                tri_colour.append(np.full(len(idx), colour_of.get(prim.get("material"), 0)))
                count += len(p)
        for child in node.get("children", []):
            visit(child, world)

    for root in gltf["scenes"][gltf.get("scene", 0)]["nodes"]:
        visit(root, np.eye(4))
    return np.concatenate(points), np.concatenate(tris), np.concatenate(tri_colour), colours


# ------------------------------------------------------------------- the shell

def mesh_object(name: str, points: np.ndarray, tris: np.ndarray) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(name)
    mesh.vertices.add(len(points))
    mesh.vertices.foreach_set("co", points.astype(np.float32).ravel())
    mesh.loops.add(tris.size)
    mesh.loops.foreach_set("vertex_index", tris.astype(np.int32).ravel())
    mesh.polygons.add(len(tris))
    mesh.polygons.foreach_set("loop_start", np.arange(0, tris.size, 3, dtype=np.int32))
    mesh.update(calc_edges=True)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def apply_modifiers(obj: bpy.types.Object) -> None:
    depsgraph = bpy.context.evaluated_depsgraph_get()
    mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(depsgraph))
    obj.modifiers.clear()
    old, obj.data = obj.data, mesh
    bpy.data.meshes.remove(old)


def directions(n: int) -> list[Vector]:
    """n directions spread evenly over the sphere."""
    golden = math.pi * (3 - math.sqrt(5))
    out = []
    for i in range(n):
        y = 1 - 2 * (i + 0.5) / n
        r = math.sqrt(1 - y * y)
        out.append(Vector((math.cos(golden * i) * r, y, math.sin(golden * i) * r)))
    return out


def keep_visible(obj: bpy.types.Object, size: float) -> tuple[int, int]:
    """Deletes the pieces of the surface that no ray from outside reaches: the walls of enclosed
    hollows and anything inside them. Returns the pieces kept and removed."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bm.faces.ensure_lookup_table()
    tree = BVHTree.FromBMesh(bm)
    rays = directions(96)
    reach = size * 4
    seen, pieces, kept, removed = set(), [], 0, 0
    for face in bm.faces:
        if face.index in seen:
            continue
        piece, stack = [], [face]
        seen.add(face.index)
        while stack:
            f = stack.pop()
            piece.append(f)
            for edge in f.edges:
                for g in edge.link_faces:
                    if g.index not in seen:
                        seen.add(g.index)
                        stack.append(g)
        pieces.append(piece)
    doomed = []
    for piece in pieces:
        step = max(1, len(piece) // 200)
        visible = False
        for f in piece[::step]:
            start = f.calc_center_median() + f.normal * size * 1e-4
            for d in rays:
                if d.dot(f.normal) <= 0:
                    continue
                if tree.ray_cast(start, d, reach)[0] is None:
                    visible = True
                    break
            if visible:
                break
        if visible:
            kept += 1
        else:
            removed += 1
            doomed.extend(piece)
    bmesh.ops.delete(bm, geom=doomed, context="FACES")
    bm.to_mesh(obj.data)
    bm.free()
    return kept, removed


# Where in a triangle to sample the parts' colour: its centre, near each corner, and the middle of
# each edge, in barycentric weights.
SAMPLES = np.array([[1 / 3, 1 / 3, 1 / 3],
                    [0.8, 0.1, 0.1], [0.1, 0.8, 0.1], [0.1, 0.1, 0.8],
                    [0.45, 0.45, 0.1], [0.1, 0.45, 0.45], [0.45, 0.1, 0.45]])


def paint(obj: bpy.types.Object, points: np.ndarray, tris: np.ndarray, tri_colour: np.ndarray,
          levels: int) -> int:
    """Colours each triangle of the shell like the part surface nearest to it, as its material
    index. A triangle that straddles a colour border is cut in four and coloured again, up to
    `levels` times, so that borders follow the parts closely without making the whole shell
    finer. Returns the triangles added."""
    tree = BVHTree.FromPolygons(points.tolist(), tris.tolist(), epsilon=0.0)
    find = tree.find_nearest
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    before = len(bm.faces)
    for level in range(levels + 1):
        faces = list(bm.faces)
        corners = np.array([[v.co[:] for v in f.verts] for f in faces])
        where = np.einsum("sk,nkd->nsd", SAMPLES, corners).reshape(-1, 3)
        votes = tri_colour[np.fromiter((find(Vector(p))[2] for p in where), dtype=np.int64,
                                       count=len(where))].reshape(len(faces), len(SAMPLES))
        mixed = (votes != votes[:, :1]).any(axis=1)
        for f, row in zip(faces, votes):
            values, counts = np.unique(row, return_counts=True)
            f.material_index = int(values[np.argmax(counts)])
        if level == levels or not mixed.any():
            break
        edges = {e for f, m in zip(faces, mixed) if m for e in f.edges}
        bmesh.ops.subdivide_edges(bm, edges=list(edges), cuts=1, use_grid_fill=True)
        bmesh.ops.triangulate(bm, faces=bm.faces[:])  # the new faces inherit their material index
    added = len(bm.faces) - before
    bm.to_mesh(obj.data)
    bm.free()
    return added


def colours_of(mesh: bpy.types.Mesh) -> np.ndarray:
    colour = np.empty(len(mesh.polygons), dtype=np.int32)
    mesh.polygons.foreach_get("material_index", colour)
    return colour.astype(np.int64)


def tidy_colours(mesh: bpy.types.Mesh, colour: np.ndarray, rounds: int = 2) -> np.ndarray:
    """Recolours lone triangles that disagree with all their neighbours, which a coarse mesh
    makes along colour borders."""
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bm.faces.ensure_lookup_table()
    neighbours = [[g.index for e in f.edges for g in e.link_faces if g is not f] for f in bm.faces]
    bm.free()
    for _ in range(rounds):
        new = colour.copy()
        for i, near in enumerate(neighbours):
            if near and all(colour[j] != colour[i] for j in near):
                values, counts = np.unique(colour[near], return_counts=True)
                new[i] = values[np.argmax(counts)]
        colour = new
    return colour


# ------------------------------------------------------------------- writing the .glb

class Writer:
    def __init__(self) -> None:
        self.bin = bytearray()
        self.gltf = {"asset": {"version": "2.0"},
                     "extensionsUsed": ["KHR_mesh_quantization"], "extensionsRequired": ["KHR_mesh_quantization"],
                     "scene": 0, "scenes": [{"nodes": [0]}], "nodes": [], "meshes": [], "materials": [],
                     "accessors": [], "bufferViews": [], "buffers": []}

    def view(self, data: bytes, target: int, stride: int | None = None) -> int:
        while len(self.bin) % 4:
            self.bin.append(0)
        view = {"buffer": 0, "byteOffset": len(self.bin), "byteLength": len(data), "target": target}
        if stride:
            view["byteStride"] = stride
        self.bin += data
        self.gltf["bufferViews"].append(view)
        return len(self.gltf["bufferViews"]) - 1

    def accessor(self, **fields) -> int:
        self.gltf["accessors"].append(fields)
        return len(self.gltf["accessors"]) - 1

    def save(self, path: Path) -> int:
        while len(self.bin) % 4:
            self.bin.append(0)
        self.gltf["buffers"] = [{"byteLength": len(self.bin)}]
        text = json.dumps(self.gltf, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        text += b" " * (-len(text) % 4)
        total = 12 + 8 + len(text) + 8 + len(self.bin)
        with path.open("wb") as out:
            out.write(struct.pack("<4sII", b"glTF", 2, total))
            out.write(struct.pack("<I4s", len(text), b"JSON"))
            out.write(text)
            out.write(struct.pack("<I4s", len(self.bin), b"BIN\x00"))
            out.write(self.bin)
        return total


def write(path: Path, shell: bpy.types.Object, colour: np.ndarray, colours: list[tuple], authors: list[str]) -> int:
    mesh = shell.data
    mesh.set_sharp_from_angle(angle=math.radians(CREASE_DEGREES))
    mesh.calc_loop_triangles()
    co = np.empty(len(mesh.vertices) * 3)
    mesh.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3)
    loops = np.empty(len(mesh.loop_triangles) * 3, dtype=np.int64)
    mesh.loop_triangles.foreach_get("loops", loops)
    loops = loops.reshape(-1, 3)
    loop_vertex = np.empty(len(mesh.loops), dtype=np.int64)
    mesh.loops.foreach_get("vertex_index", loop_vertex)
    normals = np.empty(len(mesh.loops) * 3)
    mesh.corner_normals.foreach_get("vector", normals)
    normals = np.clip(np.round(normals.reshape(-1, 3) * 127), -127, 127).astype(np.int64)

    # Positions as 16-bit integers within the model's bounding box; the node scales them back.
    low, high = co.min(axis=0), co.max(axis=0)
    centre = (low + high) / 2
    scale = float((high - low).max()) / 65534
    q = np.round((co - centre) / scale).astype(np.int64)

    w = Writer()
    primitives = []
    for c, (rgba, metal, rough) in enumerate(colours):
        tri = loops[colour == c]
        if not len(tri):
            continue
        material = len(w.gltf["materials"])
        w.gltf["materials"].append({"pbrMetallicRoughness": {
            "baseColorFactor": list(rgba), "metallicFactor": metal, "roughnessFactor": rough}})
        # Split into chunks whose vertices fit 16-bit indices.
        start = 0
        while start < len(tri):
            chunk = tri[start:start + 20000]
            start += len(chunk)
            corner = chunk.ravel()
            key = np.column_stack([loop_vertex[corner], normals[corner]])
            unique, inverse = np.unique(key, axis=0, return_inverse=True)
            pos = np.zeros((len(unique), 4), dtype=np.int16)
            pos[:, :3] = q[unique[:, 0]]
            nor = np.zeros((len(unique), 4), dtype=np.int8)
            nor[:, :3] = unique[:, 1:]
            idx = inverse.reshape(-1).astype(np.uint16)
            primitives.append({
                "attributes": {
                    "POSITION": w.accessor(bufferView=w.view(pos.tobytes(), ARRAY_BUFFER, 8), componentType=SHORT,
                                           count=len(pos), type="VEC3",
                                           min=pos[:, :3].min(axis=0).tolist(), max=pos[:, :3].max(axis=0).tolist()),
                    "NORMAL": w.accessor(bufferView=w.view(nor.tobytes(), ARRAY_BUFFER, 4), componentType=BYTE,
                                         normalized=True, count=len(nor), type="VEC3")},
                "indices": w.accessor(bufferView=w.view(idx.tobytes(), ELEMENT_ARRAY_BUFFER),
                                      componentType=UNSIGNED_SHORT, count=len(idx), type="SCALAR"),
                "material": material})
    w.gltf["meshes"].append({"primitives": primitives})
    s = scale
    w.gltf["nodes"].append({"mesh": 0, "matrix": [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0,
                                                    float(centre[0]), float(centre[1]), float(centre[2]), 1]})
    w.gltf["asset"].update({"copyright": COPYRIGHT, "extras": {"ldraw_authors": authors}})
    return w.save(path)


# ------------------------------------------------------------------- main

def main() -> int:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    parser = argparse.ArgumentParser(prog="glb_to_shell.py", description=__doc__.split("\n\n")[0])
    parser.add_argument("input", type=Path, help="the parts-level .glb from ldraw_to_glb.py")
    parser.add_argument("output", type=Path, help="the shell .glb to write")
    parser.add_argument("--voxel", type=float, default=0.35, help="voxel size in mm (default: 0.35)")
    parser.add_argument("--triangles", type=int, default=60000, help="triangles to simplify the shell to, before colour borders add some (default: 60000)")
    parser.add_argument("--refine", type=int, default=2,
                        help="times to cut the triangles along colour borders finer (default: 2)")
    parser.add_argument("--blend", type=Path, help="also save the shell as a .blend, to inspect it")
    args = parser.parse_args(argv)

    gltf, binary = read_glb(args.input)
    points, tris, tri_colour, colours = triangles(gltf, binary)
    authors = gltf.get("asset", {}).get("extras", {}).get("ldraw_authors", [])
    size = float((points.max(axis=0) - points.min(axis=0)).max())

    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj)

    # Weld the parts' seams, so that each part is as closed as it can be before the remesh.
    shell = mesh_object("shell", points, tris)
    bm = bmesh.new()
    bm.from_mesh(shell.data)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=size * 1e-6)
    bm.to_mesh(shell.data)
    bm.free()

    remesh = shell.modifiers.new("remesh", "REMESH")
    remesh.mode = "VOXEL"
    remesh.voxel_size = args.voxel / 1000
    remesh.adaptivity = 0.0
    apply_modifiers(shell)
    fused = len(shell.data.polygons)
    decimate = shell.modifiers.new("decimate", "DECIMATE")
    decimate.decimate_type = "COLLAPSE"
    decimate.use_collapse_triangulate = True
    decimate.ratio = min(1.0, args.triangles / max(1, 2 * len(shell.data.polygons)))
    apply_modifiers(shell)
    bm = bmesh.new()
    bm.from_mesh(shell.data)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bm.to_mesh(shell.data)
    bm.free()
    kept, removed = keep_visible(shell, size)

    for i in range(len(colours)):
        shell.data.materials.append(bpy.data.materials.new(f"c{i}"))
    added = paint(shell, points, tris, tri_colour, args.refine)

    colour = tidy_colours(shell.data, colours_of(shell.data))
    shell.data.polygons.foreach_set("material_index", colour.astype(np.int32))
    if args.blend:
        for m, (rgba, _, _) in zip(shell.data.materials, colours):
            m.diffuse_color = rgba
        bpy.ops.wm.save_as_mainfile(filepath=str(args.blend.resolve()))

    total = write(args.output, shell, colour, colours, authors)
    print(f"{args.output}: {total / 1e6:.2f} MB, {len(colour):,} triangles in {len(set(colour.tolist()))} colours; "
          f"{len(tris):,} part triangles fused into {fused:,} at {args.voxel} mm, "
          f"{kept} visible pieces kept and {removed} hidden ones removed, "
          f"{added:,} triangles added along colour borders")
    return 0


if __name__ == "__main__":
    # Blender carries on, and exits with 0, after a script fails; leave with the script's code.
    try:
        code = main()
    except SystemExit as stop:
        code = stop.code if isinstance(stop.code, int) else 2
    except Exception:
        traceback.print_exc()
        code = 1
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code)
