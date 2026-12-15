"""E7: the checker passes clean runs and catches every pre-installed bug."""

import pytest

from fleetcast.config import Bugs
from fleetcast.scenarios import TRIGGERS


@pytest.mark.parametrize("bug", sorted(TRIGGERS))
def test_each_bug_is_caught_and_its_absence_passes(run, bug):
    trigger, invariant = TRIGGERS[bug]
    clean = run(trigger(Bugs()), timeout=90)
    assert clean.ok(), clean.text()
    broken = run(trigger(Bugs.of(bug)), timeout=90)
    assert not broken.ok(invariant), f"{bug} not caught by {invariant}\n{broken.text()}"
