import asyncio
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))


@pytest.fixture
def run():
    """Run a coroutine with a hard timeout (no pytest-asyncio dependency)."""

    def runner(coro, timeout: float = 60.0):
        return asyncio.run(asyncio.wait_for(coro, timeout))

    return runner
