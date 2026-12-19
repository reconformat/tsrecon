# Conformance fixtures

Sample `wall` and `meld` files with the content a conforming v01 reader must return.
`index.json` lists them. Each entry has:

| Field | Meaning |
|---|---|
| `name` | Fixture name, also its directory. |
| `file` | The recon file, relative to this directory. |
| `expected` | Canonical JSON the reader must produce (below). |
| `checks` | For files too large for a full `expected.json`: sampled checks instead (below). |
| `truncated` | `true` if a reader should report that the file ends in an incomplete entry ([CLARIFICATIONS.md](../CLARIFICATIONS.md) section 9). It is not part of the canonical JSON. |
| `corrupt` | `true` if a reader may either produce `expected` or report the file as corrupt (9.2). |
| `error` | `true` if a reader must reject the file. |
| `data_only` | With `error`: the reader must refuse the file's data, but may read its header (names and metadata). A dump of the whole file fails either way. |
| `covers` | Sections of CLARIFICATIONS.md the fixture exercises. |
| `description` | What the fixture contains. |

## Canonical JSON

Every implementation provides a way to print a file in this form, for example `recon dump FILE`
in pyrecon:

```json
{
  "format": "wall",
  "metadata": {},
  "tables": {
    "<table>": {
      "metadata": {},
      "variables": {
        "<variable>": {"metadata": {}, "values": []}
      }
    }
  },
  "objects": {
    "<object>": {"metadata": {}, "fields": {}}
  }
}
```

- `format` is `wall` or `meld`.
- `metadata` holds the file metadata (`fmeta`), table metadata (`tmeta`), a variable's
  entry in `vmeta`, or an object's metadata. Absent and nil metadata are written as `{}` (3.3).
- `variables` holds every signal and alias of a table, keyed by name. `values` are after the
  alias's or variable's transform has been applied (section 8). The canonical form does not
  record which variables are aliases, because a meld does not either.
- `fields` is an object's value: for a wall, its field entries applied in order (5.1.5).
- Values are written as JSON. Float 32 values are written as the double they widen to, so
  `0.1` stored as float 32 appears as `0.10000000149011612`.

## Comparing

`tools/compare.py` defines the comparison and `tools/check.py` runs it:

- Objects compare by key, whatever the key order. Arrays compare element by element.
- Numbers compare by value, so `1` and `1.0` are equal: JSON parsers in some languages cannot
  tell them apart. Booleans are never equal to numbers.
- Integers compare exactly, including those beyond 2^53, so the JSON parser on the reading side
  must keep 64-bit integers exact.
- Floats compare exactly. Every value in the fixtures is exactly representable after the
  arithmetic the spec defines.

A `checks.json` holds, per table, the variable count, the row count and, for a sample of
variables, their metadata and first and last three values.

## Running

```
python tools/check.py recon dump                          # pyrecon
python tools/check.py python tools/reference_reader.py    # the reference reader
```

The command is run once per fixture, with the fixture's path appended, and must print the
canonical JSON on stdout, or exit non-zero for an error.

## How the fixtures are made

`python tools/make_fixtures.py` regenerates everything except the legacy files, and gives
byte-identical output each time.

- **Generated fixtures** (`wall-*`, `meld-*`) are written byte by byte with msgpack, following
  CLARIFICATIONS.md, without using any recon implementation. Each `expected.json` is built
  from the content the fixture is meant to hold. The generator then checks that
  `tools/reference_reader.py`, a small reader written from CLARIFICATIONS.md, reads the bytes
  back to exactly that.
- **Legacy fixtures** (`legacy-*`) are byte-exact copies, or byte-exact prefixes ending on an
  entry boundary, of files written by the original implementations. They come from jrecon's
  `src/test/resources/samples`. Their expected output comes from the reference reader and
  agrees with pyrecon's reader.
