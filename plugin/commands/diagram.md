---
description: Draw what was built in this session - flow and architecture - as a terminal diagram, saved with a Mermaid version
argument-hint: "[turn | auto on | auto off]"
allowed-tools: Bash(clamux diagram:*), Bash(git diff:*), Bash(git status:*), Write
---
Arguments: "$ARGUMENTS"

If the arguments are "auto on" or "auto off", run `clamux diagram $ARGUMENTS`, report its answer in one line and stop.

Otherwise draw what was developed in this conversation (only the last turn if the arguments say "turn"):

1. Work from what you changed and already know. Use git diff / git status if that helps; do not re-read whole files
   you already have in context.
2. Print the diagram in a ```text block: at most 78 columns, 30 lines and 8 boxes. It must read at a glance:
   - A box holds a number and a name on its first line and, at most, a second line of four words or fewer saying
     what it does. Never lists of functions, fields, columns or bullets inside a box: details go under the block.
   - Lay the boxes out on a grid: the main flow top to bottom, one box per row; side by side only for a branch, at
     most three per row. Between rows, a connector (┬ or ┯ on the box edge, │, then ▼) with a label of four words
     or fewer to its right; ──▶ / ◀── between boxes on the same row.
   - New: heavy borders (┏━┓ ┃ ┗━┛). Changed: dashed (┌╌╌┐ ╎ └╌╌┘). Already there: light (┌─┐ │ └─┘). One space
     of padding inside; every line of a box has the same width, and boxes in a column share it. Check it.
   - More than 8 boxes: split it into two diagrams, each within the same limits.
   Example of the shape (not of the content):
          ┌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┐
          ╎ [1] userRateLimit.ts     ╎
          ╎     middleware do limite ╎
          └╌╌╌╌╌╌╌╌╌╌╌╌╌┬╌╌╌╌╌╌╌╌╌╌╌╌┘
                        │ registrar(chamada)
                        ▼
          ┏━━━━━━━━━━━━━━━━━━━━━━━━━━┓
          ┃ [2] userRateLimitRotas   ┃
          ┃     soma em memória      ┃
          ┗━━━━━━━━━━━━━┯━━━━━━━━━━━━┛
                        │ lote a cada 30 s
                        ▼
          ┏━━━━━━━━━━━━━━━━━━━━━━━━━━┓
          ┃ [3] rate_limit_rota      ┃
          ┃     1 linha por rota     ┃
          ┗━━━━━━━━━━━━━━━━━━━━━━━━━━┛
   Under the block, outside it: the details as a numbered list matching the boxes, one line each ("[2] Map
   keyed by user, method and route; flushed every 30 s or 500 pairs"); then one legend line, and one line
   "Decision: ..." with the main design decision and why.
3. Draw the flow when the work is a flow (request → handler → storage), the architecture when it is structural;
   when both matter, draw them as two separate text blocks, flow first, each within the same limits.
4. Save it to docs/diagrams/<YYYY-MM-DD>-<short-topic>.md in the project (create the folder): a title, the text
   diagram, the same boxes and numbers as a ```mermaid block (short labels, no lists), the numbered details and
   the decision line.
5. End with one line: the path of the file.
