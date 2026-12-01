# Site observer regression proofs

Run the Worker suite from `site` with `node --test tests/call-timing.test.mjs`. It uses the committed migrations, SQLite, a simulated clock and mocked OpenAI sockets and hangups.

Run `node tests/standby-browser.mjs` from the same directory with Playwright and Chromium installed. To use an existing installation, set `PLAYWRIGHT_MODULE` to its module path and `CHROMIUM_EXECUTABLE` to its browser binary. Playwright fulfills the page and every network request locally.

| Trigger | PR head `3a4bd71` | After the fix |
| --- | --- | --- |
| Create and cancel a response with empty output at 20 s | Standby moved from 60 s to 80 s | One hangup at 60 s |
| Speech at 61 s during a replacement handshake | Zero listeners saw speech. The heartbeat hung up at 62 s | One listener saw speech, the heartbeat returned 200, and both sockets overlapped after upgrade. One hangup at 121 s |
| Speech at 59.8 s with the D1 activity update held | Concurrent cleanup hung up at 60 s | Heartbeat returned 200 while the update was still pending. Zero hangups. D1 recorded 119.8 s after release |
| One-second browser grant followed by a push-to-talk transcript | Chromium sent one end request and no confirmation | One confirmation heartbeat, open microphone, zero end requests. A transient 503 kept the call live. A final 409 ended it |
| D1 unavailable at 60 s | Zero upstream hangups until recovery and another request at 70 s | One upstream hangup at 60 s before another request. A new admission returned 503 and made zero upstream requests |

The Worker suite also covers 30 simulated minutes across overlapping observers, a successor losing its predecessor during a D1 outage, a delayed page rotation, and sustained speech during an outage.

## Invocation budget

A 30-second observer invocation received 600 audio deltas of 3,200 base64 characters each. Its sweep had 80 expired calls available and processed two. The invocation issued 15 D1 queries, including four activity updates, plus one OpenAI upgrade and two hangups. The committed budget test counts these calls and verifies the remote effects. Eight consecutive observer invocations with overlapping sockets and a cleanup backlog peaked at 22 D1 queries and three OpenAI requests in one invocation.

The 30-second probe used 5.95 ms median Node main-thread CPU across five runs, with a range of 5.85–6.98 ms. The timed section includes the SQLite mock, event generation, dispatch, receipt, sweep and release. Cloudflare bills its own runtime's CPU. The Free limits used for sizing are 10 ms CPU, 50 subrequests and 50 D1 queries per invocation. [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)

The PR #2 and #3 replay uses an output-text delta for a simulated active turn. The old fixture emitted only `response.created`, which now represents an empty response. Hosted measurements still need to establish sideband overlap and event delivery, Worker CPU at real event rates, request cancellation and D1 latency. The fallback without a live observer is described in the [Site README](../README.md#voice-call-expiry).
