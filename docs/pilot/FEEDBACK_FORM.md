# AEGIS pilot feedback form

SOW 2, Deliverable 3. Target: at least 8 responses. Build it as an online form
(Google Forms or similar) with these questions in this order, and send it to every
pilot participant after their first paid call and again at the end of the pilot.
Export the responses to `docs/pilot/feedback/responses.csv`.

It should take five minutes. Only questions 1, 2 and 4 are required.

1. Your role (required)
   - Agent developer / API provider / Other: ____
2. Your agent_id or API endpoint (required, so we can match your usage)
3. How long from opening the quickstart to your first decision?
   - Under 10 minutes / 10 to 30 minutes / 30 to 60 minutes / Over an hour / Did not get there
4. How easy was it to get your first paid call working? (required)
   - 1 (very hard) to 5 (very easy)
5. Where did you get stuck, if anywhere? (free text)
6. Which of these did you try?
   - A paid call that went through
   - A refusal (over cap, off whitelist)
   - A payment that needed approval
   - Checking a payment on chain or with the verifier
7. How much do you trust that your agent cannot spend outside its policy?
   - 1 (not at all) to 5 (completely)
8. What is missing before you would use this for real money? (free text)
9. How likely are you to recommend AEGIS to another developer?
   - 0 to 10
10. The one thing we should fix first: (free text)
11. May we contact you about your answers? (email, optional)

## What we do with it

The most common answer to question 10, weighed with question 5, picks the one
feedback-driven fix the SOW requires. Record the choice, the responses it rests
on, and the commit that fixes it in `docs/pilot/FIX.md`.
