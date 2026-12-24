# Draftline RGA vs Yjs

Apple M1, darwin/arm64, Node v26.15.0, 8 GB RAM. Median of 5 runs.

| scenario | ops | engine | local ms | local ops/s | merge ms | merge ops/s | payload B | B/update | heap MB |
|---|---:|---|---:|---:|---:|---:|---:|---:|---:|
| sequential (1 replica) | 10,000 | Draftline RGA | 46.9 | 213,415 | 7.1 | 1,402,729 | 32,095 | 12.6 | 0.52 |
| sequential (1 replica) | 10,000 | Yjs | 52.6 | 190,152 | 25.6 | 390,427 | 38,153 | 14.7 | 0.75 |
| concurrent (3 replicas) | 9,999 | Draftline RGA | 16.7 | 598,020 | 4.6 | 1,445,935 | 34,723 | 12.7 | 0.61 |
| concurrent (3 replicas) | 9,999 | Yjs | 35.8 | 278,956 | 25.1 | 265,786 | 41,938 | 14.8 | 0.79 |
| sequential (1 replica) | 50,000 | Draftline RGA | 1,185.8 | 42,166 | 34.9 | 1,434,365 | 178,443 | 14.2 | 2.86 |
| sequential (1 replica) | 50,000 | Yjs | 197.4 | 253,285 | 123.1 | 406,032 | 216,709 | 16.9 | 3.41 |
| concurrent (3 replicas) | 49,998 | Draftline RGA | 417.6 | 119,724 | 22.4 | 1,488,230 | 173,313 | 13.5 | 3.05 |
| concurrent (3 replicas) | 49,998 | Yjs | 183.6 | 272,256 | 127.5 | 261,490 | 207,015 | 15.8 | 3.77 |

- local: N local edits, each also producing its binary update.
- merge: a replica applying the other side's incremental updates one by one.
- payload: full-state update of the final document. B/update: average incremental update.
- heap: retained V8 heap of the final document after forced GC.
- Yjs offers far more (rich types, undo, subdocuments); this compares plain-text editing only.
