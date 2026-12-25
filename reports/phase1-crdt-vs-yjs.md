# Draftline RGA vs Yjs

Apple M1, darwin/arm64, Node v26.15.0, 8 GB RAM. Median of 5 runs.

| scenario | ops | engine | local ms | local ops/s | merge ms | merge ops/s | payload B | Yjs V2 B | B/update | heap MB |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential (1 replica) | 10,000 | Draftline RGA | 10.9 | 916,184 | 9.0 | 1,113,513 | 32,095 | - | 12.6 | 0.54 |
| sequential (1 replica) | 10,000 | Yjs | 46.9 | 213,265 | 23.4 | 428,068 | 38,153 | 28,325 | 14.7 | 0.66 |
| concurrent (3 replicas) | 9,999 | Draftline RGA | 8.6 | 1,164,531 | 4.8 | 1,396,533 | 34,723 | - | 12.7 | 0.61 |
| concurrent (3 replicas) | 9,999 | Yjs | 36.9 | 270,724 | 25.0 | 266,484 | 41,938 | 35,326 | 14.8 | 0.81 |
| sequential (1 replica) | 50,000 | Draftline RGA | 69.5 | 719,657 | 33.4 | 1,499,183 | 178,443 | - | 14.2 | 2.76 |
| sequential (1 replica) | 50,000 | Yjs | 200.8 | 248,977 | 123.5 | 404,708 | 216,709 | 150,600 | 16.9 | 3.71 |
| concurrent (3 replicas) | 49,998 | Draftline RGA | 45.0 | 1,109,892 | 22.4 | 1,488,747 | 173,313 | - | 13.5 | 3.01 |
| concurrent (3 replicas) | 49,998 | Yjs | 189.7 | 263,542 | 132.8 | 250,974 | 207,015 | 160,716 | 15.8 | 3.79 |

- local: N local edits, each also producing its binary update.
- merge: a replica applying the other side's incremental updates one by one.
- payload: full-state update of the final document. B/update: average incremental update.
- Yjs V2: the same Yjs state in its optional compact encoding (Draftline has one format).
- heap: retained V8 heap of the final document after forced GC.
- Yjs offers far more (rich types, undo, subdocuments); this compares plain-text editing only.

## Local edit time (ms): position cache vs baseline

| scenario | ops | Draftline before | Draftline now | speed-up | Yjs now |
|---|---:|---:|---:|---:|---:|
| sequential (1 replica) | 10,000 | 46.9 | 10.9 | 4.3x | 46.9 |
| concurrent (3 replicas) | 9,999 | 16.7 | 8.6 | 1.9x | 36.9 |
| sequential (1 replica) | 50,000 | 1,185.8 | 69.5 | 17.1x | 200.8 |
| concurrent (3 replicas) | 49,998 | 417.6 | 45.0 | 9.3x | 189.7 |
