# Questions and definitions

People ask for things nobody has defined yet, and two people ask for the same thing in different words. This is how Canvas handles both without guessing.

## What happens when someone asks

The words that name the measurement are matched against metric names, labels and synonyms (`src/questions/match.ts`). No language model is involved, so the same words always match the same metrics. Breakdowns ("by plan"), years and filler words are ignored.

| Result | When | What the person sees |
| --- | --- | --- |
| Defined | A metric's name, label or synonym says exactly what was asked, or an earlier choice settles it | The metric it will use, its definition, and who chose it |
| Ambiguous | Several fit, or the closest one is only a partial match | The candidates, to pick from |
| Draft | An unpublished metric fits and no published one does (editors and administrators) | The metric, marked not approved |
| Undefined | Nothing fits | A way to log the question or define a metric, and what a dashboard would show instead |

Words that change the number stay part of the question. "Refunds", "refund rate", "how many refunds" and "average refund" are four different questions, and so are "spend" and "spend per customer". An earlier answer is reused only when the measurement is the same, so "customers not paying" never gets the answer to "paying customers".

A request can name several metrics ("ending MRR and ARPU"). A suggested dashboard covers one table, so Canvas says which metric it leaves out.

If a question is ambiguous, the first press of Build points at the choices. A second press builds the suggested dashboard, which is named on screen.

Matching is on words, in any script, but the stemming and filler words are English. A question in another language matches only names and synonyms written in that language.

## Whose choice counts

1. Your own latest choice.
2. An administrator's answer, which also replaces any personal choice made before it.
3. Another person's choice, if everyone who asked picked the same metric.

If people picked different metrics, Canvas asks and shows how many picked each. Two teams may need two metrics, and it does not side with the majority.

## Open questions

**Data & Metrics → Open questions** lists what no agreed metric answers. Editors see the questions and how many people asked. Administrators also see who. A question is flagged at three different people, and one `question.repeated` message is posted to `SC_ALERT_WEBHOOK_URL` when that is set.

An editor can define a metric from the question; it follows the same checks as any [proposed metric](modeler.md#proposed-metrics-a-field-made-to-order). An administrator then approves it, uses a published metric instead, or dismisses the question. A dismissed question comes back if someone new asks, or if someone adds it again on purpose.

Publishing also settles any open question the metric answers, whichever way it was published: because it was drafted for that question, because someone was already shown it, or because its wording matches. Removing a metric clears the answers that pointed at it.

Everyone who asked is told on their home page, except the person who settled it:

- **Your question has a metric now**: they had not seen a number.
- **A number you used was approved**: same calculation as the one they used.
- **A number you used has a new definition**: the calculation is different, and they should check what they shared.

The comparison is between definitions, not values. A different definition can give the same number, and the same definition can give a different one when the data changes.

## AI and MCP

`resolve_question` returns the same result to an assistant and logs undefined questions. `propose_metric` defines one, for editors and administrators. In the public sandbox, `resolve_question` still matches but logs nothing. Assistants are told to name the metric they used and say when it is not approved. That is an instruction to the model, not something Canvas can enforce in its wording.

## Storage

Records live in the dashboard database, per source, and are included in library backups. The public sandbox stores none of this: it can tell you which metric a question means, but does not remember or log it.

| Method and path | Who |
| --- | --- |
| `POST /api/questions/resolve` `{ question }` | everyone |
| `POST /api/questions/choose` `{ question, metric }` | everyone |
| `POST /api/questions/ask` `{ question, noMatch?, reopen? }` | everyone |
| `GET /api/questions/open` | editors, administrators |
| `POST /api/questions/open/:id/answer` `{ metric }` | administrators |
| `POST /api/questions/open/:id/dismiss` | administrators |
| `GET /api/questions/notices`, `POST /api/questions/notices/:id/read` | the person they are for |
