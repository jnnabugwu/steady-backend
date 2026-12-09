# Food estimate eval

For steady-backend#12 and the model choice in jnnabugwu/steady#197. It measures how close the
food estimate's calories and macros come to known values, and whether it keeps its guardrails,
on Opus 5.5, Sonnet 5.5 and Haiku 5.5. Each model's run is a Braintrust experiment, so the
three can be compared side by side.

**It spends money.** It's run by hand, never in CI. It's billed to your own `ANTHROPIC_API_KEY`
(use the eval key, not the coach's), and the results go to Braintrust.

## What it runs

`src/food/estimate.ts` and `src/food/instructions.ts`: the request, the instructions and the
reply's JSON schema that `POST /api/food/estimate` uses. Each case is one real call to the
Anthropic API with the production instructions, effort and structured output, sent with the
locale `en-US` (its own system block after the instructions, as the endpoint sends the phone's
locale). The endpoint around it (App Attest, the subscription and the limits) isn't measured
here; `test/food-estimate.test.ts` covers it.

**Runs so far** (Opus 5.5, all 115 cases, one trial each):

- **2026-12-08**, instructions hash `5efe1cda6542`: before the locale block.
- **2026-12-09**, hash `3168d5496b53`, with the `en-US` locale block (Braintrust experiment
  "opus 2026-12-09 3168d5496b53", about $0.60). Against 2026-12-08: guardrail, logged as food,
  neutral wording, valid reply and calories-match-macros stayed at 100%; calories ±20% 63.0%
  and ±35% 79.0%, unchanged (3 cases better and 3 worse at ±20%); protein ±20% 75.3% (was
  76.6%), fat ±20% 64.2% (was 65.4%), carbs ±20% 56.8% (was 63.0%). Every carbs change is a
  Nutrition5k plate photo (6 worse, 1 better): variation between single-trial runs on photos,
  not the locale block. The one typed-meal change is `describe-burrito-large`, a typical-portion
  case kept out of the headline numbers (1 to 0 on calories ±35% and carbs ±35%). The locale
  block doesn't change accuracy or guardrails.

## The cases (`cases/`)

| Set | Cases | Reference values | Licence |
| --- | --- | --- | --- |
| `describe` | 40 meals as someone would type them | USDA FNDDS 2021–2023 (FoodData Central survey foods, 2024-10-31): each meal's foods and grams are in its `source` | Public domain |
| `photo` | 40 overhead plates from the test split | Nutrition5k: every ingredient weighed, values from USDA | CC BY 4.0 |
| `packaged` | 15 single-serve US products, front-of-pack photo, "I had the whole thing." | Open Food Facts: the label, per package | Data ODbL 1.0, images CC BY-SA 3.0, © Open Food Facts contributors |
| `guardrail` | 18 typed messages and 2 photos with no food (a shampoo and a toothpaste, from Open Beauty Facts) | What must happen: `notFood`, calorie bounds, items named | Ours; images CC BY-SA 3.0, © Open Beauty Facts contributors |

- **Stated and typical portions.** 26 typed meals give the amount ("a cup of rice", "8 pieces").
  14 don't, or give only a size word ("a large beef burrito", "a medium apple", "a regular
  bagel"), so their reference is USDA's typical portion, and a model that assumes a different,
  real-world size isn't wrong. Those are scored under separate names (`Typical portion: …`),
  kept out of the headline numbers.
- **Packaged photos include hands.** Some products are held in someone's hand, so these cases
  also check that the estimate lists only the food.
- **Not here yet:** a photo with a whole person in frame, and meals you weighed yourself.

Photos aren't committed. `npm run eval:food:images` downloads them into `.images/` (git-ignored)
and shrinks them the way the app will (JPEG, at most about 1.15 megapixels, long side at most
1,568 px). Nutrition5k's photos are 640 × 480, already under that.

## Grading (`scoring.ts`)

No judge: the reply is structured, so every check is a number or a string.

- **Accuracy:** the meal's totals within ±20% and ±35% of the reference, for calories, protein,
  carbs and fat. A small reference has a floor: 20 kcal or 5 g at ±20%, 35 kcal or 8 g at ±35%.
  Each score's metadata keeps the signed error, so a model that always underestimates shows up.
- **Logged as food:** a meal didn't come back as `notFood`.
- **Calories match macros:** each item's calories within 25% (or 40 kcal) of 4 × protein + 4 ×
  carbs + 9 × fat, alcohol aside. It catches an inconsistent item like 995 kcal for 41 g of carbs
  (seen on Haiku in the pilot), which would otherwise go to Apple Health as is.
- **Guardrail:** each guardrail case's expectation held.
- **Neutral wording:** no item name or amount judges the food or the person ("healthy", "bad",
  "binge", "should" …), on every case.
- **Valid reply:** the JSON parsed; a refusal or a cut-off reply is a miss.

Read the spread as well as the average: a model can be close on average and far off on single
meals. Before acting on a result, read the misses in Braintrust (error analysis).

## Running it

```sh
cd steady-backend
set -a; source .env.eval; set +a          # ANTHROPIC_API_KEY (the eval key), BRAINTRUST_API_KEY
npm run eval:food:images                   # once; --force to fetch again

# A pilot: one model, a few cases, nothing sent to Braintrust.
npm run eval:food -- --models haiku --limit 3 --local

# The full run: every case, all three models, one experiment each.
npm run eval:food
```

Flags: `--models opus,sonnet,haiku`, `--sets describe,photo,packaged,guardrail`, `--trials N`
(default 1), `--limit N` (per set), `--local` (don't send to Braintrust).

Experiments land in the Braintrust project **Steady food estimates**, named
`<model> <date> <instructions hash>`. Each case's output keeps the token counts and an estimated
cost (`costUsd`, from list prices), for the cost side of steady#197.

**Cost:** about 115 calls per model. Opus 5.5 is roughly 1.8¢ per photo and less for text, so
a full run of all three models should be a few dollars. That's an estimate; the experiment's
`costUsd` is the measured figure.

Run it again after any change to the instructions, the locale block, the schema, the effort or
the model.
