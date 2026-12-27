# Questions and definitions

People ask for things nobody has defined yet, and two people ask for the same thing in different words. This is how Canvas handles both without guessing.

## What happens when someone asks

The words that name the measurement are matched against metric names, labels and synonyms (`src/questions/match.ts`). No language model is involved, so the same words always give the same result. Breakdowns ("by plan"), dates and filler are ignored.

| Result | When | What the person sees |
| --- | --- | --- |
| Defined | One metric fits, or an earlier choice settles it | The metric it will use, its definition, and who chose it |
| Ambiguous | Several fit, or one fits only part of the question | The candidates, to pick from |
| Draft | Only an unpublished metric fits (editors and administrators) | The metric, marked not approved |
| Undefined | Nothing fits | A way to log the question or define a metric, and what a dashboard would show instead |

Matching is on words. "Refunds last month" and "what is our refund rate" are treated as the same question, so an administrator should check the wordings listed before settling one.

## Whose choice counts

1. Your own latest choice.
2. An administrator's answer, which also replaces any personal choice made before it.
3. Another person's choice, if everyone who asked picked the same metric.

If people picked different metrics, Canvas asks and shows how many picked each. Two teams may need two metrics, and it does not side with the majority.

## Open questions

**Data & Metrics → Open questions** lists what no agreed metric answers. Editors see the questions and how many people asked. Administrators also see who. A question is flagged at three different people, and one `question.repeated` message is posted to `SC_ALERT_WEBHOOK_URL` when that is set.

An editor can define a metric from the question; it follows the same checks as any [proposed metric](modeler.md#proposed-metrics-a-field-made-to-order). An administrator then approves it, uses a published metric instead, or dismisses the question. A dismissed question comes back if someone new asks.

Everyone who asked is told on their home page, except the person who settled it:

- **Your question has a metric now**: they had not seen a number.
- **A number you used was approved**: same calculation as the one they used.
- **A number you used has a new definition**: the calculation is different, and they should check what they shared.

The comparison is between definitions, not values. A different definition can give the same number, and the same definition can give a different one when the data changes.

## AI and MCP

`resolve_question` returns the same result to an assistant and logs undefined questions. `propose_metric` defines one, for editors and administrators. Assistants are told to name the metric they used and say when it is not approved. That is an instruction to the model, not something Canvas can enforce in its wording.

## Storage

Records live in the dashboard database, per source, and are included in library backups. The public sandbox stores none of this: it can tell you which metric a question means, but does not remember or log it.

| Method and path | Who |
| --- | --- |
| `POST /api/questions/resolve` `{ question }` | everyone |
| `POST /api/questions/choose` `{ question, metric }` | everyone |
| `POST /api/questions/ask` `{ question, noMatch? }` | everyone |
| `GET /api/questions/open` | editors, administrators |
| `POST /api/questions/open/:id/answer` `{ metric }` | administrators |
| `POST /api/questions/open/:id/dismiss` | administrators |
| `GET /api/questions/notices`, `POST /api/questions/notices/:id/read` | the person they are for |
