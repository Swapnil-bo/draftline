# Draftline RGA vs Yjs

Apple M1, darwin/arm64, Node v26.15.0, 8 GB RAM. Median of 5 runs.

| scenario | ops | engine | local ms | local ops/s | merge ms | merge ops/s | payload B | Yjs V2 B | B/update | heap MB |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential (1 replica) | 10,000 | Draftline RGA | 10.8 | 924,880 | 8.0 | 1,257,058 | 32,095 | - | 12.6 | 0.53 |
| sequential (1 replica) | 10,000 | Yjs | 40.3 | 247,866 | 23.5 | 425,396 | 38,153 | 28,325 | 14.7 | 0.73 |
| concurrent (3 replicas) | 9,999 | Draftline RGA | 8.9 | 1,117,394 | 4.5 | 1,469,091 | 34,723 | - | 12.7 | 0.61 |
| concurrent (3 replicas) | 9,999 | Yjs | 37.4 | 267,565 | 24.9 | 267,912 | 41,938 | 35,326 | 14.8 | 0.79 |
| sequential (1 replica) | 50,000 | Draftline RGA | 70.1 | 713,223 | 36.1 | 1,384,826 | 178,443 | - | 14.2 | 2.75 |
| sequential (1 replica) | 50,000 | Yjs | 204.6 | 244,336 | 126.4 | 395,562 | 216,709 | 150,600 | 16.9 | 3.71 |
| concurrent (3 replicas) | 49,998 | Draftline RGA | 45.4 | 1,101,588 | 23.5 | 1,416,005 | 173,313 | - | 13.5 | 2.99 |
| concurrent (3 replicas) | 49,998 | Yjs | 189.3 | 264,130 | 130.2 | 256,019 | 207,015 | 160,716 | 15.8 | 3.79 |

- local: N local edits, each also producing its binary update.
- merge: a replica applying the other side's incremental updates one by one.
- payload: full-state update of the final document. B/update: average incremental update.
- Yjs V2: the same Yjs state in its optional compact encoding (Draftline has one format).
- heap: retained V8 heap of the final document after forced GC.
- Yjs offers far more (rich types, undo, subdocuments); this compares plain-text editing only.

## Local edit time (ms): position cache vs baseline

| scenario | ops | Draftline before | Draftline now | speed-up | Yjs now |
|---|---:|---:|---:|---:|---:|
| sequential (1 replica) | 10,000 | 46.9 | 10.8 | 4.3x | 40.3 |
| concurrent (3 replicas) | 9,999 | 16.7 | 8.9 | 1.9x | 37.4 |
| sequential (1 replica) | 50,000 | 1,185.8 | 70.1 | 16.9x | 204.6 |
| concurrent (3 replicas) | 49,998 | 417.6 | 45.4 | 9.2x | 189.3 |
