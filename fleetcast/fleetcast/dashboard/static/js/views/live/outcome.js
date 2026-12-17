/**
 * How a release ends, told on every page: main.js feeds watchOutcomes() every frame and it raises a
 * toast when a release in flight
 *   passes the judge     "v55 qua giám khảo, Đạt 6/6. Đang chờ 12 máy đủ khối để chốt."   info
 *   loses its barrier    "v55: rào sẵn sàng bị huỷ (…), đang mở lại."                      warning
 *   is committed         "v55 đã chốt: 12 máy chuyển sang bản mới. Giám khảo Đạt 6/6."      good, 12 s
 *   is revoked           "v55 bị thu hồi: giám khảo chấm Trượt 0/6. …"                     critical, 12 s
 * The first frame (and a switch between Thật and Mô phỏng) only sets the baseline, so opening the
 * dashboard never replays old results. A frame that would end more than three releases at once is a
 * resync, not news, and says nothing.
 */
import { toast } from "../../core.js";
import { releases, IN_FLIGHT } from "./release.js";

const OUTCOME_MS = 12000;
const RESYNC = 3;
const ABORT_WORD = {
  stalled: "có máy đứng yên, không nhận thêm khối",
  timeout: "quá lâu chưa đủ khối",
  quorum: "kho gốc mất đa số",
};

let known = null;  // "v@index" → { stage, passed }
let knownMode = "";
const abortsTold = new Set();  // txids of barriers already reported as aborted

const verdictText = (dec) => `${dec.verdict === "pass" ? "Đạt" : "Trượt"} ${dec.passed}/${dec.total}`;

/** The reason a release was revoked, without its "hard_checks:" style prefix, at most ~160 characters. */
function why(text) {
  const s = String(text || "").replace(/^[a-z_]+:\s*/i, "").trim();
  return s.length > 160 ? `${s.slice(0, 159)}…` : s;
}

function committed(r, f) {
  const n = r.tx && r.tx.participants ? r.tx.participants : ((f && f.peers) || []).length;
  const judged = r.decided ? ` Giám khảo ${verdictText(r.decided)}.` : r.manual ? " Duyệt tay." : "";
  return [`${r.label} đã chốt: ${n} máy chuyển sang bản mới.${judged}`, "good", { life: OUTCOME_MS }];
}

function revoked(r) {
  const death = r.death || {};
  if (death.by === "operator") {
    const reason = why(death.reason);
    return [`${r.label} bị thu hồi bởi người vận hành${reason ? ` (${reason})` : ""}.`, "critical", { life: OUTCOME_MS }];
  }
  const head = r.decided ? `giám khảo chấm ${verdictText(r.decided)}` : "giám khảo không nhận bản này";
  const reason = why(death.reason || r.reason);
  return [`${r.label} bị thu hồi: ${head}.${reason ? ` ${reason}` : ""}`, "critical", { life: OUTCOME_MS }];
}

function aborted(r) {
  const reason = ABORT_WORD[r.tx.reason] || "";
  return [`${r.label}: rào sẵn sàng bị huỷ${reason ? ` (${reason})` : ""}, đang mở lại.`, "warning"];
}

function passed(r, f) {
  const n = ((f && f.peers) || []).length;
  return [`${r.label} qua giám khảo, ${verdictText(r.decided)}. Đang chờ ${n} máy đủ khối để chốt.`, "info"];
}

function snapshot(list) {
  const map = new Map();
  for (const r of list) {
    map.set(`${r.v}@${r.index}`, {
      stage: r.stage,
      passed: !!(r.decided && r.decided.verdict === "pass"),
    });
  }
  return map;
}

/** Compare this frame's releases with the last one and toast what ended or changed course. */
export function watchOutcomes(f) {
  if (!f || !f.raft || !Array.isArray(f.raft.versions)) return;
  const list = releases(f);
  const mode = String(f.mode || "");
  if (!known || mode !== knownMode) {
    for (const r of list) if (r.tx && r.tx.state === "abort" && r.tx.txid) abortsTold.add(r.tx.txid);
    known = snapshot(list);
    knownMode = mode;
    return;
  }
  const news = [];
  for (const r of list) {
    const was = known.get(`${r.v}@${r.index}`);
    const wasFlying = !was || IN_FLIGHT.has(was.stage);
    if (r.stage === "current" && wasFlying) news.push(committed(r, f));
    else if (r.stage === "revoked" && wasFlying) news.push(revoked(r));
    else if (IN_FLIGHT.has(r.stage) && was) {
      if (r.decided && r.decided.verdict === "pass" && !was.passed) news.push(passed(r, f));
      const tx = r.tx;
      if (tx && tx.state === "abort" && tx.txid && !abortsTold.has(tx.txid)) {
        if (abortsTold.size > 64) abortsTold.delete(abortsTold.values().next().value);
        abortsTold.add(tx.txid);
        news.push(aborted(r));
      }
    }
  }
  known = snapshot(list);
  if (news.length > RESYNC) return;
  for (const args of news) toast(...args);
}
