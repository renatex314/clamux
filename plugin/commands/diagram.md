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
2. Print the diagram in a ```text block: at most 78 columns, 45 lines and 10 boxes. It must read at a glance:
   - Every box has the same inside layout: a header line "[n] name" (file, route, table or component, with what it
     is in parentheses when the name does not say it), a divider line, then a body of up to 5 lines.
   - Body: one fact per line, each starting with "- " (what it does, the rule it applies, what it writes, how it
     fails). Never two facts on one line joined by "·", "+" or commas. A line too long: shorten it or continue
     it on the next line indented two spaces; never break a word or a name.
   - Nothing beside a box: notes, error answers and results go in the body or on a connector label.
   - Lay the boxes out on a grid: the main flow top to bottom, one box per row; side by side only for a branch, at
     most two per row. Between rows, a connector (┬ or ┯ on the box edge, │, then ▼) with a short label to its
     right; ──▶ / ◀── between boxes on the same row.
   - New: heavy borders (┏━┓ ┃ ┣━┫ ┗━┛). Changed: dashed (┌╌╌┐ ╎ ├╌╌┤ └╌╌┘). Already there: light (┌─┐ │ ├─┤ └─┘).
     One space of padding inside; every line of a box has the same width, and boxes in a column share it. Check it.
   - More than 10 boxes: split it into two diagrams, each within the same limits.
   Example of the shape (not of the content):
         ┌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┐
         ╎ [1] userRateLimit.ts (middleware)    ╎
         ├╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┤
         ╎ - limite por usuário e IP            ╎
         ╎ - chama registrar() a cada request   ╎
         └╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┬╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┘
                             │ registrar(chamada)
                             ▼
         ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
         ┃ [2] userRateLimitRotas.ts            ┃
         ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
         ┃ - Map por usuário, método e rota     ┃
         ┃ - grava a cada 30 s ou 500 pares     ┃
         ┃ - erro no flush: loga e segue        ┃
         ┗━━━━━━━━━━━━━━━━━━━┯━━━━━━━━━━━━━━━━━━┛
                             │ lote a cada 30 s
                             ▼
         ┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┓
         ┃ [3] tabela rate_limit_rota           ┃
         ┣━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┫
         ┃ - 1 linha por usuário + rota         ┃
         ┃ - total, ultimo_acesso               ┃
         ┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━┛
   Under the block, outside it: one legend line, and one line "Decision: ..." with the main design decision and why.
3. Draw the flow when the work is a flow (request → handler → storage), the architecture when it is structural;
   when both matter, draw them as two separate text blocks, flow first, each within the same limits.
4. Save it to docs/diagrams/<YYYY-MM-DD>-<short-topic>.md in the project (create the folder): a title, the text
   diagram, the same boxes and numbers as a ```mermaid block (the name and up to two short lines per node), the
   legend and the decision line.
5. End with one line: the path of the file.
