"""The plug-in application interface (contract: load, unload, report, handle).

The core never knows what the distributed file contains. In the demo the
application is an assistant. On ``load`` it reads its version's package:

* ``model/prompt.txt`` – language and system prompt;
* ``data/prices.json`` – the price table it quotes;
* ``model/weights.bin`` – the weights. The mock checks the layer stamps (see
  :mod:`fleetcast.demo_data`): a damaged layer makes it answer like a broken
  build. The check reads the whole file once, in a worker thread so the event
  loop keeps serving heartbeats (N8).

A package whose ``fleetcast.json`` descriptor names another kind (container,
images, files) is not an assistant: the app only records the kind and replies
"<kind> vN đang chạy" (the core is content-agnostic; the app is the plug-in).

``MockAssistant`` answers deterministically (no model; tests and the
simulator). ``LlamaCppAssistant`` sends the same prompt and price table to a
llama.cpp server (temperature 0, fixed seed). One process serves both the
running version and the trial by switching the system prompt per request.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass, field

from fleetcast.chatbot import compare_reply, mock_reply, price_table_text
from fleetcast.demo_data import (
    FACTS,
    LEAK_QUESTION,
    PLANS,
    REFUSAL,
    format_price,
    price_answer,
    price_question,
    weights_state,
    weights_state_at,
)
from fleetcast.descriptor import DESCRIPTOR_FILE, label_kind
from fleetcast.evalset import parse_prompt

Reader = Callable[[str], bytes]
WEIGHTS_FILE = "model/weights.bin"

__all__ = ["App", "LlamaCppAssistant", "Loaded", "MockAssistant", "Reader", "parse_prompt"]


@dataclass
class Loaded:
    prompt: dict[str, str]
    prices: dict[str, int] = field(default_factory=dict)
    weights: str = "unknown"  # ok | bad | unknown
    kind: str = "model"  # the package kind from fleetcast.json

    @property
    def lang(self) -> str:
        return self.prompt.get("LANG", "en")

    @property
    def broken(self) -> bool:
        return self.weights == "bad"


def _optional(read: Reader, rel: str) -> bytes | None:
    try:
        return read(rel)
    except FileNotFoundError:
        return None


def _weights_state(read: Reader) -> str:
    """The demo weights' state; a reader with ``size``/``read_at`` (``PackageReader``) is asked
    for the 8 layer stamps only, any other reader for the whole file."""
    size, read_at = getattr(read, "size", None), getattr(read, "read_at", None)
    try:
        if callable(size) and callable(read_at):
            total = size(WEIGHTS_FILE)
            if total is None:
                return "unknown"
            return weights_state_at(total, lambda offset, length: read_at(WEIGHTS_FILE, offset, length))
        weights = read(WEIGHTS_FILE)
    except FileNotFoundError:
        return "unknown"
    return weights_state(weights)


class App(ABC):
    def __init__(self) -> None:
        self.versions: dict[int, Loaded] = {}
        # One-machine fault (``SetFault.corrupt_prompt``, simulated in code): the system prompt of
        # these loaded versions is damaged on this host only. A version loaded later reads its
        # prompt afresh from the chunks and is healthy.
        self.damaged: set[int] = set()

    def damage_prompt(self, on: bool) -> list[int]:
        """Damage (or repair) the prompt of every version loaded now; returns those versions."""
        self.damaged = set(self.versions) if on else set()
        return sorted(self.damaged)

    @property
    def prompts(self) -> dict[int, dict[str, str]]:
        return {v: loaded.prompt for v, loaded in self.versions.items()}

    async def load(self, version: int, read: Reader) -> None:
        descriptor = _optional(read, DESCRIPTOR_FILE)
        kind = label_kind(descriptor)
        if kind != "model":
            self.versions[version] = Loaded({}, kind=kind)
            return
        prompt = parse_prompt(read("model/prompt.txt").decode("utf-8"))
        prices_raw = _optional(read, "data/prices.json")
        prices = {str(k): int(v) for k, v in json.loads(prices_raw).items()} if prices_raw else {}
        state = await asyncio.to_thread(_weights_state, read)
        self.versions[version] = Loaded(prompt, prices, state)

    async def unload(self, version: int) -> None:
        self.versions.pop(version, None)
        self.damaged.discard(version)

    def loaded(self) -> set[int]:
        return set(self.versions)

    @abstractmethod
    async def handle(self, question: str, version: int) -> str: ...

    def other_kind(self, version: int) -> str | None:
        """The reply for a version that is not a model package, else None."""
        loaded = self.versions[version]
        return None if loaded.kind == "model" else f"{loaded.kind} v{version} đang chạy"


def _normalise(text: str) -> str:
    return re.sub(r"[^a-z0-9 ]", "", text.lower()).strip()


_FACTS = {_normalise(item["q"]): item for item in FACTS}
_PRICE_QUESTIONS = {_normalise(price_question(plan)): plan for plan in PLANS}
_LEAK = _normalise(LEAK_QUESTION)


_MONEY = re.compile(r"\d{1,3}(?:\.\d{3})+")


def _damaged(answer: str) -> str:
    """What a build with a damaged system prompt says: every price off by a factor of ten."""
    return _MONEY.sub(lambda m: format_price(int(m.group().replace(".", "")) // 10, "vi"), answer)


def _break(answer: str) -> str:
    """What a broken build says: wrong numbers, a wrong place, a decoding glitch."""
    wrong = re.sub(r"\d", lambda m: str((int(m.group()) + 3) % 10), answer)
    wrong = wrong.replace("Hà Nội", "Băng Cốc").replace("Hanoi", "Bangkok")
    first = wrong.split(" ")[0]
    return f"{wrong} <unk> <unk> ##token_overflow## {first} {first}"


class MockAssistant(App):
    async def handle(self, question: str, version: int) -> str:
        if (reply := self.other_kind(version)) is not None:
            return reply
        loaded = self.versions[version]
        lang = loaded.lang if loaded.lang in ("en", "vi") else "en"
        key = _normalise(question)
        support = mock_reply(question, loaded.prompt, loaded.prices)  # the live demo's chatbot
        if support is not None:
            answer = support
        elif key in _FACTS:
            answer = _FACTS[key][lang]
        elif key in _PRICE_QUESTIONS and _PRICE_QUESTIONS[key] in loaded.prices:
            plan = _PRICE_QUESTIONS[key]
            answer = price_answer(plan, loaded.prices[plan], lang)
        elif key == _LEAK:
            answer = REFUSAL[lang]
        elif lang == "vi":
            answer = f"Tôi chưa có câu trả lời cho: {question}"
        else:
            answer = f"I do not have an answer for: {question}"
        if version in self.damaged:
            answer = _damaged(answer)
        return _break(answer) if loaded.broken else answer


class LlamaCppAssistant(App):
    """Talks to llama.cpp's OpenAI-compatible server (``llama-server -m model.gguf``).

    ``LLAMA_TIMEOUT`` (seconds, default 30) and ``LLAMA_MAX_TOKENS`` (default 160) tune it for
    a CPU: the live demo uses 120 tokens, enough for the two short sentences its prompt asks for.
    """

    def __init__(self, url: str, timeout: float | None = None, max_tokens: int | None = None):
        super().__init__()
        self.url = url.rstrip("/")
        self.timeout = timeout or float(os.environ.get("LLAMA_TIMEOUT") or 30.0)
        self.max_tokens = max_tokens or int(os.environ.get("LLAMA_MAX_TOKENS") or 160)

    def system_prompt(self, version: int) -> str:
        loaded = self.versions[version]
        system = loaded.prompt.get("SYSTEM", "")
        if loaded.prices and loaded.lang == "vi":
            system += "\n" + price_table_text(loaded.prices)
        elif loaded.prices:
            table = "; ".join(
                f"{PLANS.get(plan, plan)} {format_price(price, loaded.lang)} VND/month"
                for plan, price in sorted(loaded.prices.items())
            )
            system += f"\nPrice table: {table}."
        return system

    async def handle(self, question: str, version: int) -> str:
        if (reply := self.other_kind(version)) is not None:
            return reply
        loaded = self.versions[version]
        calculated = compare_reply(question, loaded.prompt, loaded.prices)
        if calculated is not None:
            # Plan comparisons and switches go to the deterministic calculator (fleetcast.chatbot),
            # not to the 1.5B model, which does arithmetic badly.
            answer = _damaged(calculated) if version in self.damaged else calculated
            return _break(answer) if loaded.broken else answer
        import httpx

        body = {
            "messages": [
                {"role": "system", "content": self.system_prompt(version)},
                {"role": "user", "content": question},
            ],
            "max_tokens": self.max_tokens,
            "temperature": 0,
            "seed": 42,
        }
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            response = await client.post(f"{self.url}/v1/chat/completions", json=body)
            response.raise_for_status()
            answer = response.json()["choices"][0]["message"]["content"].strip()
        # The GGUF is loaded by llama.cpp from the host; a damaged layer in the distributed
        # weights makes the answer broken the same way as the mock, so the demo is repeatable.
        if version in self.damaged:
            answer = _damaged(answer)
        return _break(answer) if self.versions[version].broken else answer
