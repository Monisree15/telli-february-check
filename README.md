# February webhook check

On 1 February 2027, telli stops sending `call_analysis` and `call_outcome` in its `call_ended` webhooks. The replacement is `outcomes`.

In the example in telli's own docs, two of the three old results (`appointment` and `interest`) have no matching entry in `outcomes`. A customer in that position has to create them in telli first. Changing their code is not enough.

This tool finds those gaps from a real webhook and writes the fix.

## Use it

Open `index.html` in a browser and paste a `call_ended` webhook. You get:

- each old result, and whether it has a replacement
- which outcomes to create in telli, with the right type
- a reply that support can send to the customer
- a fix for JavaScript, Python, Make, n8n or Zapier

Paste several webhooks, or open several files, to check agents that have different outcomes.

## The bridge function

`keepOldFields` rebuilds the old fields from `outcomes`, so a CRM that reads them keeps working. While telli still sends the old fields, it changes nothing, so it can be added before February.

It cannot rebuild a result that has no outcome in telli. It logs a warning instead.

## Tests

    node --test

This needs Node 18 or later and Python 3. The tests run the same JavaScript, Python, Zapier and n8n code that customers copy.

## Limits

- It was built from telli's public docs, read on 30 December 2026, and has not been run against a live telli account.
- The Make formula follows Make's documented pattern but has not been run in Make. The n8n and Zapier code was run in Node, not inside those products.
- A webhook shows what telli sends, not what a customer's system reads.
- The old yes/no fields have a `details` text. The bridge fills it from the new outcome's `reason`, so the wording can differ.

Independent project. Not made or endorsed by telli.
