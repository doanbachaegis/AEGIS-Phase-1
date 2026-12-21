# AEGIS discovery interviews: guide

SOW 2, Deliverable 3. Target: 8 to 10 interviews, 30 minutes each, with people who
build AI agents that spend money or who run paid APIs that agents call.

Record answers in `docs/pilot/interviews/<date>-<initials>.md`, one file per
interview, using the template at the end. Write down what the person said, in
their words where possible. Do not fill in an answer they did not give.

## Who to talk to

| Group | How many | Looking for |
|---|---|---|
| Agent developers | 5 to 6 | Shipping or prototyping agents that call paid APIs or buy things |
| API providers | 2 to 3 | Sell an API by usage, and see or expect agent traffic |
| Ops or finance | 1 | Owns the bill or the approval for agent spend |

## Before the call

- Ask for consent to take notes. Do not record audio without written consent.
- Do not demo AEGIS before question 6. The first half is about their problem, not
  our product.

## Questions: agent developers

1. Tell me about the last agent you built that spends money, or would if it could.
   What does it buy, and how often?
2. How does it pay today? Whose card or key is it, and who can see the spend?
3. What stops you from letting it spend on its own? Tell me about a time that
   worried you, or went wrong.
4. If it overspent tonight, how would you find out, and how fast?
5. What limits would you want? Per payment, per day, per service, approvals
   above an amount? Which matters most?
6. (Show the quickstart.) What would stop you from trying this this week?
7. Your agent keeps its own key; AEGIS never holds it. Does that matter to you?
   Would you rather hand a key to a service?
8. What would have to be true for you to use this in production?

## Questions: API providers

1. How do customers pay you today? What share of your traffic is automated?
2. Have you had agent traffic you could not bill, or did not trust? What happened?
3. What do you need to know before you serve a paid request: who, how much,
   proof of payment, a limit on what they can spend?
4. (Show the 402 flow.) How much work would it be to put this in front of one
   endpoint? What would you need from us?
5. Would you accept payment in testnet USDC for a pilot? Stablecoins later?

## Closing (everyone)

- Would you join a two-week pilot? If yes, which agent or endpoint, and who on
  your side?
- Who else should we talk to?

## Notes template

```
Date:
Interviewer:
Person (role, company size; no name unless they agree):
Group: agent developer / API provider / ops-finance
Consent to notes: yes / no

What they build or sell:
How they pay or get paid today:
Biggest worry about agent spend, in their words:
Limits they asked for:
Reaction to the quickstart or the 402 flow:
Blockers to trying it:
Pilot: yes / no / maybe. Agent or endpoint:
Referrals:
```
