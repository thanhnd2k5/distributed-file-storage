"""Loading the assistant reads only the weights' layer stamps, not the whole 64 MB file."""

import asyncio

from fleetcast.app import MockAssistant
from fleetcast.blobstore import MemoryBlobStore
from fleetcast.demo_data import demo_files, weights_state, weights_state_at
from fleetcast.package import PackageReader, package_from_bytes, read_file, read_range

CHUNK = 64 * 1024


class CountingStore(MemoryBlobStore):
    def __init__(self) -> None:
        super().__init__()
        self.whole = 0
        self.ranged = 0

    def get(self, digest):
        self.whole += 1
        return super().get(digest)

    def read_at(self, digest, offset, length):
        self.ranged += length
        data = MemoryBlobStore.get(self, digest)
        return None if data is None else data[offset:offset + length]


def _stored(version: int, size: int = 8 * CHUNK):
    package = package_from_bytes(version, f"v{version}", demo_files(version, size, CHUNK), CHUNK)
    store = CountingStore()
    for digest in package.hashes:
        store.put(digest, package.chunk(digest))
    store.whole = 0
    return package.manifest, store


def test_a_range_matches_the_whole_file_across_chunk_edges():
    manifest, store = _stored(4)
    whole = read_file(manifest, "model/weights.bin", store)
    for offset, length in ((0, 64), (CHUNK - 10, 30), (3 * CHUNK + 5, 2 * CHUNK), (len(whole) - 3, 50)):
        assert read_range(manifest, "model/weights.bin", offset, length, store) == \
            whole[offset:offset + length]


def test_stamps_alone_give_the_same_state_as_the_whole_file():
    for version in (1, 2, 3, 4):  # v3 has a damaged layer
        manifest, store = _stored(version)
        whole = read_file(manifest, "model/weights.bin", store)
        reader = PackageReader(manifest, store)
        stamps = weights_state_at(reader.size("model/weights.bin"),
                                  lambda o, n: reader.read_at("model/weights.bin", o, n))
        assert stamps == weights_state(whole) == ("bad" if version == 3 else "ok")


def test_loading_the_assistant_touches_only_the_stamps():
    manifest, store = _stored(4)
    app = MockAssistant()
    asyncio.run(app.load(4, PackageReader(manifest, store)))
    weights_chunks = {d for e in manifest["files"] if e["path"] == "model/weights.bin" for d in e["chunks"]}
    assert store.ranged == 8 * 64
    assert store.whole < len(weights_chunks)  # small files (prompt, prices) only
    assert app.versions[4].weights == "ok"
