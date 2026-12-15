"""Choosing which machine to fetch a chunk from (the AI part inside each machine).

Four strategies run on the same system so they can be compared fairly (E8):

* ``random``   – BitTorrent-like: any holder, uniformly.
* ``least_loaded`` – the holder with the fewest uploads in flight (reported
  load + our own requests); a strong simple baseline (design review N5).
* ``weighted`` – a fixed Dragonfly-style score: 0.6 x load + 0.2 x same room
  + 0.1 x location + 0.1 x machine type. It sees reported load, not real speed.
* ``bandit``   – learns from measured throughput. UCB1 over a discounted mean
  (old measurements fade, so a machine that suddenly slows down loses its lead
  after a few chunks); untried sources are tried first; parallel downloads are
  spread by dividing a source's expected speed by its in-flight requests.
  No central scheduler and no training data.

These are the team's own versions on FleetCast, not BitTorrent or Dragonfly.
"""

from __future__ import annotations

import math
import random
from collections import defaultdict
from dataclasses import dataclass


@dataclass
class SourceInfo:
    load: int = 0  # uploads in flight reported by heartbeat
    same_room: bool = True
    inflight: int = 0  # our own requests in flight to this source
    waiting_bps: float = 0.0  # chunk / age of our oldest unanswered request (0 = none): a speed cap


class Selector:
    name = "base"

    def __init__(self, rng: random.Random | None = None):
        self.rng = rng or random.Random()

    def choose(self, holders: list[str], info: dict[str, SourceInfo]) -> str:
        raise NotImplementedError

    def update(self, source: str, throughput_bps: float) -> None:
        return None

    def penalize(self, source: str) -> None:
        self.update(source, 0.0)

    def snapshot(self) -> dict[str, float]:
        return {}


class RandomSelector(Selector):
    name = "random"

    def choose(self, holders: list[str], info: dict[str, SourceInfo]) -> str:
        return self.rng.choice(holders)


class LeastLoadedSelector(Selector):
    """Pick the holder with the least work queued: reported uploads + our own requests."""

    name = "least_loaded"

    def choose(self, holders: list[str], info: dict[str, SourceInfo]) -> str:
        def queued(h: str) -> int:
            source = info.get(h, SourceInfo())
            return source.load + source.inflight

        return min((queued(h), self.rng.random(), h) for h in holders)[2]


class WeightedSelector(Selector):
    """Fixed weights; mirrors the shape of Dragonfly's evaluator, simplified."""

    name = "weighted"
    MAX_LOAD = 8

    def score(self, source: str, info: SourceInfo) -> float:
        load = min(info.load + info.inflight, self.MAX_LOAD) / self.MAX_LOAD
        return 0.6 * (1.0 - load) + 0.2 * float(info.same_room) + 0.1 * 1.0 + 0.1 * 1.0

    def choose(self, holders: list[str], info: dict[str, SourceInfo]) -> str:
        scored = [(self.score(h, info.get(h, SourceInfo())), self.rng.random(), h) for h in holders]
        return max(scored)[2]


class BanditSelector(Selector):
    name = "bandit"

    def __init__(self, rng: random.Random | None = None, gamma: float = 0.8, c: float = 0.35):
        super().__init__(rng)
        self.gamma = gamma  # discount: weight of the old estimate per new sample
        self.c = c
        self.mean: dict[str, float] = defaultdict(float)
        self.count: dict[str, float] = defaultdict(float)
        self.total = 0.0

    def choose(self, holders: list[str], info: dict[str, SourceInfo]) -> str:
        """Pick the source with the smallest optimistic expected time for one more chunk.

        * speed: discounted mean of measured throughput, so old samples fade;
        * censored samples: a request still unanswered after ``age`` seconds proves the
          source is no faster than chunk/age right now, so the estimate drops before
          the slow reply even arrives (this is what reacts to "machine 3 got slow");
        * queue: our own requests already waiting there are served first (FIFO link);
        * exploration: UCB-style optimism, larger for rarely measured sources.
        """
        untried = [h for h in holders if self.count[h] == 0 and info.get(h, SourceInfo()).inflight == 0]
        if untried:
            return self.rng.choice(untried)
        log_total = math.log(max(self.total, 1.0) + 1.0)

        def expected_time(h: str) -> float:
            source = info.get(h, SourceInfo())
            speed = self.mean[h] or 1.0
            if source.waiting_bps:
                speed = min(speed, source.waiting_bps)
            optimism = 1.0 + self.c * math.sqrt(log_total / max(self.count[h], 1e-6))
            return (1 + source.inflight) / (speed * optimism)

        return min((expected_time(h), self.rng.random(), h) for h in holders)[2]

    def update(self, source: str, throughput_bps: float) -> None:
        if self.count[source] == 0:
            self.mean[source] = throughput_bps
        else:
            self.mean[source] = self.gamma * self.mean[source] + (1 - self.gamma) * throughput_bps
        self.count[source] = self.gamma * self.count[source] + 1.0
        self.total = self.gamma * self.total + 1.0

    def snapshot(self) -> dict[str, float]:
        return {source: round(value) for source, value in self.mean.items()}


def make_selector(name: str, rng: random.Random | None = None) -> Selector:
    if name == "random":
        return RandomSelector(rng)
    if name == "least_loaded":
        return LeastLoadedSelector(rng)
    if name == "weighted":
        return WeightedSelector(rng)
    if name == "bandit":
        return BanditSelector(rng)
    raise ValueError(f"unknown selector {name}")
