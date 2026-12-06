"""ChannelDeck model advisor: training tool (M2).

Reads export files written by the app (src/shared/schemas/modelExport.ts), trains a shared
tabular base model plus a small per-channel adjustment, checks it against the existing
statistical baseline, and writes a bundle the app can load (M3).
"""

__version__ = "0.1.0"
