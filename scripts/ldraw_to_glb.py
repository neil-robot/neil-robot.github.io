#!/usr/bin/env python3
"""Turn Neil's model into the binary glTF (.glb) that the site shows in 3D.

    python3 scripts/ldraw_to_glb.py "hardware/Neil robot.io" raw/neil-parts.glb --ldraw ~/ldraw

This file names and places every part, so it gives the build away: keep it out of site/.
scripts/glb_to_shell.py turns it into the shell that the site serves.

The model is a BrickLink Studio .io, or an LDraw .ldr or .mpd. The parts come from the LDraw
parts library that --ldraw names: https://library.ldraw.org/library/updates/complete.zip,
unzipped, which is the folder that holds LDConfig.ldr. Give --ldraw again to search a second
library, such as the unofficial one, after the first.

The .glb:
  - keeps the model's submodels and parts as named nodes, and stores each kind of part once;
  - is in metres, with +Y up and the front of the model towards +Z, standing on y = 0 and
    centred over the origin, as glTF viewers expect;
  - has smooth normals across curved surfaces, and sharp ones along the edges the parts draw;
  - stores positions as 16-bit and normals as 8-bit integers (KHR_mesh_quantization).

Studio names a few printed parts by their BrickLink number, such as 39367pb01 for the SPIKE
wheel. When the library has no file of that name, the part whose !KEYWORDS give that BrickLink
number stands in for it, and the script says so.

Needs Python 3.9 or later, and no packages.
"""

from __future__ import annotations

import argparse
import json
import math
import struct
import sys
import zipfile
from pathlib import Path

LDU = 0.0004                          # metres in an LDraw unit
WELD = 1000.0                         # points closer than 1/WELD LDU are one vertex
CREASE = math.cos(math.radians(55))   # never smooth across a sharper angle than this
STUDIO_PASSWORD = b"soho0909"         # older Studio versions encrypt the .io with this

# BrickLink, and so Studio, names a SPIKE motor by the colour of its back, Medium Azure, which
# LDraw draws in that fixed colour; LDraw's main colour is the housing, which is white, as
# Studio's render shows it. (part, Studio colour): LDraw colour.
HOUSING_COLOURS = {("54675.dat", 322): 15, ("54696.dat", 322): 15, ("54696p01.dat", 322): 15}

# glTF constants
ARRAY_BUFFER, ELEMENT_ARRAY_BUFFER = 34962, 34963
BYTE, SHORT, UNSIGNED_SHORT = 5120, 5122, 5123


def clean(name: str) -> str:
    """LDraw file names ignore case and may use backslashes."""
    return name.strip().replace("\\", "/").lower()


def colour_code(token: str) -> int:
    return int(token, 16) if token.lower().startswith("0x") else int(token)


# ------------------------------------------------------------------- matrices
# A placement is the 12 numbers of an LDraw type-1 line, reordered as
# (a, b, c, d, e, f, g, h, i, x, y, z): the rows of the 3x3 matrix, then the translation.

IDENTITY = (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0)


def compose(m, n):
    a, b, c, d, e, f, g, h, i, x, y, z = m
    A, B, C, D, E, F, G, H, I, X, Y, Z = n
    return (
        a * A + b * D + c * G, a * B + b * E + c * H, a * C + b * F + c * I,
        d * A + e * D + f * G, d * B + e * E + f * H, d * C + e * F + f * I,
        g * A + h * D + i * G, g * B + h * E + i * H, g * C + h * F + i * I,
        a * X + b * Y + c * Z + x, d * X + e * Y + f * Z + y, g * X + h * Y + i * Z + z,
    )


def apply(m, p):
    a, b, c, d, e, f, g, h, i, x, y, z = m
    px, py, pz = p
    return (a * px + b * py + c * pz + x, d * px + e * py + f * pz + y, g * px + h * py + i * pz + z)


def determinant(m):
    a, b, c, d, e, f, g, h, i = m[:9]
    return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)


def tidy(m):
    """Studio writes rotations with noise such as -1.000001. Make a near-rotation exact,
    keeping a mirror a mirror, so that the glTF node matrix is a clean rotation."""
    cols = [[m[0], m[3], m[6]], [m[1], m[4], m[7]], [m[2], m[5], m[8]]]
    if any(abs(math.sqrt(sum(v * v for v in col)) - 1) > 1e-3 for col in cols):
        return m  # a real scale: keep it
    basis = []
    for col in cols:
        v = col[:]
        for e in basis:
            dot = sum(p * q for p, q in zip(v, e))
            v = [p - dot * q for p, q in zip(v, e)]
        length = math.sqrt(sum(p * p for p in v))
        basis.append([p / length for p in v])
    (a, d, g), (b, e, h), (c, f, i) = basis
    return (a, b, c, d, e, f, g, h, i, m[9], m[10], m[11])


def sub(p, q):
    return (p[0] - q[0], p[1] - q[1], p[2] - q[2])


def cross(p, q):
    return (p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0])


def dot(p, q):
    return p[0] * q[0] + p[1] * q[1] + p[2] * q[2]


def unit(p):
    length = math.sqrt(dot(p, p))
    return (p[0] / length, p[1] / length, p[2] / length) if length > 0 else (0.0, 1.0, 0.0)


# ---------------------------------------------------------------- LDraw files

class LDrawFile:
    """One LDraw file, read once: its title, its back-face culling (BFC) state, and what it draws."""

    def __init__(self, name: str, lines: list[str], where: str) -> None:
        self.name = name
        self.where = where          # "model", "part", "subpart" or "primitive"
        self.title = ""
        self.authors: list[str] = []
        self.licence = ""
        self.org = ""               # the !LDRAW_ORG type, such as "Part"
        self.certified = False      # True once "0 BFC CERTIFY": its winding can be trusted
        self.refs = []              # (colour, placement, file name, inverted, cull)
        self.polys = []             # (colour, points, counter-clockwise, cull)
        self.edges = []             # (point, point): the part's drawn edges, kept sharp
        self.parse(lines)

    def parse(self, lines: list[str]) -> None:
        ccw, cull, invert_next = True, True, False
        for index, raw in enumerate(lines):
            tok = raw.split()
            if not tok:
                continue
            kind = tok[0]
            if kind == "0":
                if index == 0:
                    self.title = raw.strip()[1:].strip()
                meta = tok[1] if len(tok) > 1 else ""
                if meta == "BFC":
                    words = {w.upper() for w in tok[2:]}
                    if "NOCERTIFY" in words:
                        self.certified = False
                    elif "CERTIFY" in words:
                        self.certified = True
                    if "CW" in words:
                        ccw = False
                    elif "CCW" in words:
                        ccw = True
                    if "NOCLIP" in words:
                        cull = False
                    elif "CLIP" in words:
                        cull = True
                    if "INVERTNEXT" in words:
                        invert_next = True
                elif meta == "Author:" and len(tok) > 2:
                    self.authors.append(raw.split(None, 2)[2].strip())
                elif meta == "!LICENSE":
                    self.licence = raw.split(None, 2)[2].strip() if len(tok) > 2 else ""
                elif meta == "!LDRAW_ORG" and len(tok) > 2:
                    self.org = tok[2]
                continue
            try:
                if kind == "1" and len(tok) >= 15:
                    fields = raw.split(None, 14)
                    v = [float(t) for t in fields[2:14]]
                    placement = (v[3], v[4], v[5], v[6], v[7], v[8], v[9], v[10], v[11], v[0], v[1], v[2])
                    self.refs.append((colour_code(fields[1]), placement, clean(fields[14]), invert_next, cull))
                elif kind in ("3", "4"):
                    n = int(kind)
                    v = [float(t) for t in tok[2:2 + 3 * n]]
                    if len(v) == 3 * n:
                        points = tuple((v[3 * k], v[3 * k + 1], v[3 * k + 2]) for k in range(n))
                        self.polys.append((colour_code(tok[1]), points, ccw, cull))
                elif kind == "2":
                    v = [float(t) for t in tok[2:8]]
                    if len(v) == 6:
                        self.edges.append(((v[0], v[1], v[2]), (v[3], v[4], v[5])))
            except ValueError:
                print(f"warning: {self.name}: can't read line {index + 1}: {raw.strip()[:60]}", file=sys.stderr)
            invert_next = False  # INVERTNEXT applies only to the line right after it

    @property
    def is_part(self) -> bool:
        """A part is drawn as one mesh; a model is a group of parts and submodels."""
        return self.where != "model" or self.org.lower().replace("unofficial_", "") in ("part", "shortcut")


def split_mpd(text: str) -> tuple[str, dict[str, list[str]]]:
    """The files of a multi-part model, by their clean names, and the name of the main one."""
    lines = text.splitlines()
    if not any(line.split()[:2] == ["0", "FILE"] for line in lines):
        return "(main)", {"(main)": lines}  # a plain .ldr
    files: dict[str, list[str]] = {}
    main = ""
    current = None
    for line in lines:
        tok = line.split()
        if tok[:2] == ["0", "FILE"]:
            current = clean(line.split(None, 2)[2] if len(tok) > 2 else "")
            files[current] = []
            main = main or current
        elif tok[:2] == ["0", "NOFILE"]:
            current = None
        elif current is not None:
            files[current].append(line)
    return main, files


def read_model(path: Path) -> str:
    if path.suffix.lower() != ".io":
        return path.read_text(encoding="utf-8-sig", errors="replace")
    with zipfile.ZipFile(path) as io:
        try:
            data = io.read("model.ldr")
        except RuntimeError:  # encrypted, as older versions of Studio save it
            data = io.read("model.ldr", pwd=STUDIO_PASSWORD)
    return data.decode("utf-8-sig", errors="replace")


class Library:
    """Finds LDraw files: the model's own submodels first, then the parts libraries in order."""

    def __init__(self, roots: list[Path], model_files: dict[str, list[str]]) -> None:
        self.model_files = model_files
        self.index: dict[str, Path] = {}
        for root in reversed(roots):  # the first library wins
            for folder in ("models", "p", "parts"):
                base = root / folder
                for path in base.rglob("*"):
                    if path.is_file():
                        self.index[clean(f"{folder}/{path.relative_to(base).as_posix()}")] = path
        self.roots = roots
        self.files: dict[str, LDrawFile | None] = {}
        self.bricklink: dict[str, Path] | None = None
        self.stand_ins: dict[str, str] = {}
        self.missing: set[str] = set()

    def get(self, name: str) -> LDrawFile | None:
        if name not in self.files:
            self.files[name] = self.load(name)
        return self.files[name]

    def load(self, name: str) -> LDrawFile | None:
        if name in self.model_files:
            return LDrawFile(name, self.model_files[name], "model")
        for folder in ("parts", "p", "models"):
            path = self.index.get(f"{folder}/{name}")
            if path:
                break
        else:
            path = self.by_bricklink_number(name)
            if path is None:
                self.missing.add(name)
                return None
            folder = "parts"
        where = {"models": "model", "p": "primitive"}.get(folder, "subpart" if name.startswith("s/") else "part")
        lines = path.read_text(encoding="utf-8-sig", errors="replace").splitlines()
        return LDrawFile(name, lines, where)

    def by_bricklink_number(self, name: str) -> Path | None:
        if self.bricklink is None:
            self.bricklink = {}
            for key, path in sorted(self.index.items()):
                if not key.startswith("parts/") or key.startswith("parts/s/"):
                    continue
                with path.open(encoding="utf-8", errors="replace") as fh:
                    for line in fh:
                        if line[:1] not in ("0", "\n", "\r", ""):
                            break  # the header is over
                        if line.startswith("0 !KEYWORDS"):
                            for word in line[11:].split(","):
                                w = word.split()
                                if len(w) == 2 and w[0].lower() == "bricklink":
                                    self.bricklink.setdefault(w[1].lower() + ".dat", path)
        path = self.bricklink.get(name)
        if path:
            self.stand_ins[name] = path.name
        return path

    def colours(self) -> dict[int, dict]:
        for root in self.roots:
            config = root / "LDConfig.ldr"
            if config.is_file():
                break
        else:
            sys.exit("error: no LDConfig.ldr in the --ldraw folder")
        table = {}
        for line in config.read_text(encoding="utf-8", errors="replace").splitlines():
            tok = line.split()
            if len(tok) < 7 or tok[:2] != ["0", "!COLOUR"]:
                continue
            fields: dict[str, str] = {}
            for k in range(3, len(tok) - 1):  # the first VALUE; a MATERIAL may add another
                fields.setdefault(tok[k].upper(), tok[k + 1])
            try:
                table[int(fields["CODE"])] = {
                    "name": tok[2].replace("_", " "),
                    "rgb": fields["VALUE"].lstrip("#"),
                    "alpha": int(fields.get("ALPHA", 255)),
                    "finish": next((w for w in ("CHROME", "PEARLESCENT", "RUBBER", "MATTE_METALLIC", "METAL")
                                    if w in (t.upper() for t in tok)), ""),
                }
            except (KeyError, ValueError):
                continue
        return table


# ------------------------------------------------------------- part geometry

class PartMesh:
    """A part's triangles, in its own LDraw coordinates, grouped by colour and by whether
    their back faces can be culled. Colour 16 is the colour the part is placed with."""

    def __init__(self, name: str) -> None:
        self.name = name
        self.triangles = []   # (colour, one-sided, (p, q, r)), counter-clockwise from outside
        self.edges = []
        self.groups: dict[tuple[int, bool], list[dict]] = {}  # chunks of fewer than 65,536 vertices
        self.points = []
        self.low = self.high = None

    def flatten(self, library: Library, f: LDrawFile, m, colour, inverted, certified, cull) -> None:
        certified = certified and f.certified
        for c, points, ccw, poly_cull in f.polys:
            world = [apply(m, p) for p in points]
            if inverted == ccw:  # wound clockwise as placed: turn it round
                world.reverse()
            one_sided = certified and cull and poly_cull
            col = colour if c in (16, 24) else c
            self.triangles.append((col, one_sided, (world[0], world[1], world[2])))
            if len(world) == 4:
                self.triangles.append((col, one_sided, (world[0], world[2], world[3])))
        for p, q in f.edges:
            self.edges.append((apply(m, p), apply(m, q)))
        for c, placement, child, invert_next, ref_cull in f.refs:
            sub_file = library.get(child)
            if sub_file is not None:
                self.flatten(library, sub_file, compose(m, placement), colour if c in (16, 24) else c,
                             inverted ^ invert_next ^ (determinant(placement) < 0), certified, cull and ref_cull)

    def build(self) -> None:
        """Weld the vertices, smooth the normals, and index the triangles of each group."""
        key_of = {}
        points = []

        def vertex(p):
            key = (round(p[0] * WELD), round(p[1] * WELD), round(p[2] * WELD))
            i = key_of.get(key)
            if i is None:
                i = key_of[key] = len(points)
                points.append(p)
            return i

        faces = []  # (colour, one-sided, (i, j, k), unit normal, corner angles)
        for colour, one_sided, (p, q, r) in self.triangles:
            i, j, k = vertex(p), vertex(q), vertex(r)
            if i == j or j == k or k == i:
                continue
            n = cross(sub(q, p), sub(r, p))
            if dot(n, n) < 1e-12:
                continue
            angles = []
            for a, b, c in ((p, q, r), (q, r, p), (r, p, q)):
                u, w = unit(sub(b, a)), unit(sub(c, a))
                angles.append(math.acos(max(-1.0, min(1.0, dot(u, w)))))
            faces.append((colour, one_sided, (i, j, k), unit(n), angles))
        self.triangles = []

        hard = set()
        for p, q in self.edges:
            a = key_of.get((round(p[0] * WELD), round(p[1] * WELD), round(p[2] * WELD)))
            b = key_of.get((round(q[0] * WELD), round(q[1] * WELD), round(q[2] * WELD)))
            if a is not None and b is not None and a != b:
                hard.add((min(a, b), max(a, b)))
        self.edges = []

        # Corners join when their faces meet along a soft edge, with the same winding.
        users: dict[tuple[int, int], list] = {}
        for fi, (_, _, verts, _, _) in enumerate(faces):
            for c in range(3):
                a, b = verts[c], verts[(c + 1) % 3]
                users.setdefault((min(a, b), max(a, b)), []).append((fi, c, a < b))
        parent = list(range(3 * len(faces)))

        def root(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        for edge, sharing in users.items():
            if len(sharing) < 2 or edge in hard:
                continue
            for s in range(len(sharing)):
                f1, c1, forward1 = sharing[s]
                for t in range(s + 1, len(sharing)):
                    f2, c2, forward2 = sharing[t]
                    if forward1 == forward2 or dot(faces[f1][3], faces[f2][3]) < CREASE:
                        continue
                    # corner c of a face starts the edge c -> c+1; the other face runs it backwards
                    for x, y in ((3 * f1 + c1, 3 * f2 + (c2 + 1) % 3), (3 * f1 + (c1 + 1) % 3, 3 * f2 + c2)):
                        rx, ry = root(x), root(y)
                        if rx != ry:
                            parent[rx] = ry

        sums: dict[int, list[float]] = {}
        for fi, (_, _, _, n, angles) in enumerate(faces):
            for c in range(3):
                s = sums.setdefault(root(3 * fi + c), [0.0, 0.0, 0.0])
                w = angles[c]
                s[0] += n[0] * w
                s[1] += n[1] * w
                s[2] += n[2] * w

        # Each group is cut into chunks of fewer than 65,536 vertices, so 16-bit indices suffice.
        for fi, (colour, one_sided, verts, _, _) in enumerate(faces):
            chunks = self.groups.setdefault((colour, one_sided), [])
            if not chunks or len(chunks[-1]["points"]) > 65535 - 3:
                chunks.append({"lookup": {}, "points": [], "normals": [], "indices": []})
            group = chunks[-1]
            for c in range(3):
                n = unit(sums[root(3 * fi + c)])
                q = (round(n[0] * 127), round(n[1] * 127), round(n[2] * 127))
                key = (verts[c], q)
                idx = group["lookup"].get(key)
                if idx is None:
                    idx = group["lookup"][key] = len(group["points"])
                    group["points"].append(points[verts[c]])
                    group["normals"].append(q)
                group["indices"].append(idx)
        for chunks in self.groups.values():
            for group in chunks:
                del group["lookup"]
        if points:
            self.low = tuple(min(p[k] for p in points) for k in range(3))
            self.high = tuple(max(p[k] for p in points) for k in range(3))
        self.points = points

    @property
    def triangle_count(self) -> int:
        return sum(len(g["indices"]) // 3 for chunks in self.groups.values() for g in chunks)


# ------------------------------------------------------------------- the .glb

def linear(channel: int) -> float:
    c = channel / 255
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


class Writer:
    def __init__(self, colours: dict[int, dict]) -> None:
        self.colours = colours
        self.bin = bytearray()
        self.gltf = {
            "asset": {"version": "2.0"},
            "extensionsUsed": ["KHR_mesh_quantization"],
            "extensionsRequired": ["KHR_mesh_quantization"],
            "scene": 0, "scenes": [], "nodes": [], "meshes": [], "materials": [],
            "accessors": [], "bufferViews": [], "buffers": [],
        }
        self.material_index: dict[tuple[int, bool], int] = {}
        self.part_data: dict[str, dict] = {}       # part name -> accessors per group, and its quantization
        self.mesh_index: dict[tuple[str, int], int] = {}
        self.unknown_colours: set[int] = set()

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

    def material(self, code: int, double_sided: bool) -> int:
        key = (code, double_sided)
        if key not in self.material_index:
            if code in self.colours:
                c = self.colours[code]
            elif code >= 0x2000000:  # an LDraw direct colour, 0x2RRGGBB
                c = {"name": f"#{code & 0xFFFFFF:06X}", "rgb": f"{code & 0xFFFFFF:06X}", "alpha": 255, "finish": ""}
            else:
                self.unknown_colours.add(code)
                c = self.colours.get(16, {"name": "Main Colour", "rgb": "7F7F7F", "alpha": 255, "finish": ""})
            rgb = [linear(int(c["rgb"][k:k + 2], 16)) for k in (0, 2, 4)]
            metal, rough = {"CHROME": (1.0, 0.15), "METAL": (1.0, 0.35), "MATTE_METALLIC": (0.6, 0.5),
                            "PEARLESCENT": (0.3, 0.3), "RUBBER": (0.0, 0.85)}.get(c["finish"], (0.0, 0.35))
            m = {"name": c["name"], "pbrMetallicRoughness": {
                "baseColorFactor": [round(v, 5) for v in rgb] + [round(c["alpha"] / 255, 4)],
                "metallicFactor": metal, "roughnessFactor": rough}}
            if c["alpha"] < 255:
                m["alphaMode"] = "BLEND"
            if double_sided:
                m["doubleSided"] = True
            m["extras"] = {"ldraw_colour": code}
            self.gltf["materials"].append(m)
            self.material_index[key] = len(self.gltf["materials"]) - 1
        return self.material_index[key]

    def store_part(self, part: PartMesh) -> dict:
        """Write a part's vertices once, quantized to 16 bits within its bounding box."""
        if part.name in self.part_data:
            return self.part_data[part.name]
        low, high = part.low, part.high
        centre = tuple((low[k] + high[k]) / 2 for k in range(3))
        extent = max(high[k] - low[k] for k in range(3)) or 1.0
        scale = extent / 65534  # positions fit -32767..32767
        groups = []
        for key, chunks in sorted(part.groups.items()):
            for g in chunks:
                q = [tuple(round((p[k] - centre[k]) / scale) for k in range(3)) for p in g["points"]]
                pos = b"".join(struct.pack("<hhhh", x, y, z, 0) for x, y, z in q)
                nor = b"".join(struct.pack("<bbbb", x, y, z, 0) for x, y, z in g["normals"])
                idx = struct.pack(f"<{len(g['indices'])}H", *g["indices"])
                groups.append((key, {
                    "POSITION": self.accessor(bufferView=self.view(pos, ARRAY_BUFFER, 8), componentType=SHORT,
                                              count=len(q), type="VEC3",
                                              min=[min(v[k] for v in q) for k in range(3)],
                                              max=[max(v[k] for v in q) for k in range(3)]),
                    "NORMAL": self.accessor(bufferView=self.view(nor, ARRAY_BUFFER, 4), componentType=BYTE,
                                            normalized=True, count=len(q), type="VEC3"),
                    "indices": self.accessor(bufferView=self.view(idx, ELEMENT_ARRAY_BUFFER),
                                             componentType=UNSIGNED_SHORT, count=len(g["indices"]), type="SCALAR"),
                }))
        data = {"groups": groups, "centre": centre, "scale": scale}
        self.part_data[part.name] = data
        return data

    def mesh(self, part: PartMesh, title: str, colour: int) -> int:
        key = (part.name, colour)
        if key not in self.mesh_index:
            data = self.store_part(part)
            primitives = []
            for (c, one_sided), acc in data["groups"]:
                primitives.append({
                    "attributes": {"POSITION": acc["POSITION"], "NORMAL": acc["NORMAL"]},
                    "indices": acc["indices"],
                    "material": self.material(colour if c == 16 else c, not one_sided),
                })
            self.gltf["meshes"].append({"name": title, "primitives": primitives})
            self.mesh_index[key] = len(self.gltf["meshes"]) - 1
        return self.mesh_index[key]

    def node(self, **fields) -> int:
        self.gltf["nodes"].append(fields)
        return len(self.gltf["nodes"]) - 1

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


def gltf_matrix(m) -> list[float]:
    """An LDraw placement as a column-major glTF matrix."""
    a, b, c, d, e, f, g, h, i, x, y, z = m
    return [float(f"{v:.9g}") + 0.0 for v in (a, d, g, 0, b, e, h, 0, c, f, i, 0, x, y, z, 1)]


# ------------------------------------------------------------------- the model

class Converter:
    def __init__(self, library: Library, writer: Writer) -> None:
        self.library = library
        self.writer = writer
        self.parts: dict[str, PartMesh] = {}
        self.instances = 0
        self.low = [math.inf] * 3
        self.high = [-math.inf] * 3

    def part(self, name: str, f: LDrawFile) -> PartMesh | None:
        if name not in self.parts:
            mesh = PartMesh(name)
            mesh.flatten(self.library, f, IDENTITY, 16, False, True, True)
            mesh.build()
            self.parts[name] = mesh if mesh.groups else None
        return self.parts[name]

    def place(self, mesh: PartMesh, title: str, colour: int, placement, **fields) -> int:
        """A node that draws `mesh` at `placement`. The node also scales the mesh's 16-bit
        positions back to LDraw units."""
        data = self.writer.store_part(mesh)
        s, (cx, cy, cz) = data["scale"], data["centre"]
        dequantize = (s, 0.0, 0.0, 0.0, s, 0.0, 0.0, 0.0, s, cx, cy, cz)
        return self.writer.node(mesh=self.writer.mesh(mesh, title, colour),
                                matrix=gltf_matrix(compose(placement, dequantize)), **fields)

    def walk(self, f: LDrawFile, colour: int, world) -> list[int]:
        """The glTF nodes for what a model file places, in order."""
        nodes = []
        if f.polys:  # a model can draw a few polygons of its own
            own = LDrawFile(f.name + "#own", [], "part")
            own.polys, own.edges, own.certified = f.polys, f.edges, f.certified
            mesh = self.part(own.name, own)
            if mesh:
                nodes.append(self.place(mesh, f.title, colour, IDENTITY, name=f.title or f.name))
                self.measure(mesh, world)
        for c, placement, child, _, _ in f.refs:
            sub_file = self.library.get(child)
            if sub_file is None:
                continue
            col = colour if c in (16, 24) else c
            placement = tidy(placement)
            here = compose(world, placement)
            if not sub_file.is_part:
                children = self.walk(sub_file, col, here)
                nodes.append(self.writer.node(name=sub_file.title or child, matrix=gltf_matrix(placement),
                                              children=children))
                continue
            mesh = self.part(child, sub_file)
            if mesh is None:
                continue
            col = HOUSING_COLOURS.get((child, col), col)
            number = child[:-4] if child.endswith(".dat") else child
            nodes.append(self.place(mesh, sub_file.title or number, col, placement,
                                    name=f"{number} {sub_file.title}".strip(),
                                    extras={"ldraw_part": child, "ldraw_colour": col}))
            self.instances += 1
            self.measure(mesh, here)
        return nodes

    def measure(self, mesh: PartMesh, world) -> None:
        for p in mesh.points:
            w = apply(world, p)
            for k in range(3):
                if w[k] < self.low[k]:
                    self.low[k] = w[k]
                if w[k] > self.high[k]:
                    self.high[k] = w[k]


def credits(library: Library) -> list[str]:
    """Everyone who made the library files the model uses, for the CC BY attribution."""
    names: dict[str, None] = {}
    for f in library.files.values():
        if f is not None and f.where != "model":
            for author in f.authors:
                names.setdefault(author, None)
    return sorted(names, key=str.lower)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("model", type=Path, help="the model: a Studio .io, or an LDraw .ldr or .mpd")
    parser.add_argument("output", type=Path, help="the .glb to write")
    parser.add_argument("--ldraw", type=Path, action="append", required=True,
                        help="an LDraw parts library: the folder with LDConfig.ldr, parts/ and p/")
    parser.add_argument("--name", default="Neil", help="the name of the model's root node (default: Neil)")
    args = parser.parse_args()

    main_name, model_files = split_mpd(read_model(args.model))
    library = Library(args.ldraw, model_files)
    writer = Writer(library.colours())
    converter = Converter(library, writer)

    main_file = library.get(main_name)
    children = converter.walk(main_file, 16, IDENTITY)
    if library.missing:
        print("error: the library lacks these files: " + ", ".join(sorted(library.missing)), file=sys.stderr)
        return 1
    if not converter.instances:
        print("error: the model places no parts", file=sys.stderr)
        return 1

    # LDraw has -Y up and the front towards -Z. Turn it half a turn about X, scale it to
    # metres, and stand it on the origin.
    (x0, y0, z0), (x1, y1, z1) = converter.low, converter.high
    root = [LDU, 0, 0, 0, 0, -LDU, 0, 0, 0, 0, -LDU, 0,
            round(-LDU * (x0 + x1) / 2, 7), round(LDU * y1, 7), round(LDU * (z0 + z1) / 2, 7), 1]
    root_node = writer.node(name=args.name, matrix=root, children=children)
    writer.gltf["scenes"].append({"name": args.name, "nodes": [root_node]})
    writer.gltf["asset"].update({
        "generator": "neil-robot.github.io scripts/ldraw_to_glb.py",
        "copyright": "Copyright 2026 the Neil Robot authors. All rights reserved. The part shapes come "
                     "from the LDraw.org Parts Library (https://library.ldraw.org), under CC BY 2.0 and "
                     "CC BY 4.0, by the authors in extras.ldraw_authors; converted to glTF.",
        "extras": {"ldraw_authors": credits(library)},
    })

    size = writer.save(args.output)
    unique = sum(p.triangle_count for p in converter.parts.values() if p)
    placed = 0
    for node in writer.gltf["nodes"]:
        if "mesh" in node:
            placed += sum(writer.gltf["accessors"][prim["indices"]]["count"] // 3
                          for prim in writer.gltf["meshes"][node["mesh"]]["primitives"])
    for name, found in sorted(library.stand_ins.items()):
        print(f"note: {name} is not in the library; used {found}, which has BrickLink number {name[:-4]}")
    if writer.unknown_colours:
        print("warning: colours not in LDConfig.ldr, drawn as colour 16: "
              + ", ".join(map(str, sorted(writer.unknown_colours))), file=sys.stderr)
    size_m = [round((converter.high[k] - converter.low[k]) * LDU, 3) for k in range(3)]
    print(f"{args.output}: {size / 1e6:.2f} MB, {converter.instances} parts of {len(converter.parts)} kinds, "
          f"{unique:,} triangles stored, {placed:,} drawn, {size_m[0]} x {size_m[1]} x {size_m[2]} m")
    return 0


if __name__ == "__main__":
    sys.exit(main())
