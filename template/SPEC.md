# <Prototype name>

<!--
How to use this form:
- Replace every <placeholder> (the text in angle brackets) with your own words.
  The factory refuses to start while any <placeholder> is left. If real text needs angle
  brackets or the word TODO (an HTML tag like <button>, say), put it in backticks.
- Text inside these comment markers is a hint. You can leave it or delete it.
- Keep it short. One or two pages is plenty for a quick prototype.
- Full guide with examples: docs/writing-a-spec.md in the factory kit.
-->

## What we're building

<!-- Two to five sentences. What is it, who is it for, and why does it matter? -->

<What it is, in plain words. Who it helps and what problem it solves.>

## Who uses it and main flows

<!-- Name each kind of user. Then list the main things they do, step by step. -->

- <Kind of user>: <what they want to get done>
- Main flow 1: <step> -> <step> -> <what they see at the end>
- Main flow 2: <step> -> <step> -> <what they see at the end>

## Done means

<!--
Each item is one thing a person can do or see, that a test can check.
Number them D1, D2, D3 ... Keep the "- D1:" form exactly.
Good: "- D1: A visitor can create a poll with a question and 2 to 6 options and gets a share link."
Bad:  "- D1: The app is easy to use."  (no test can check "easy")
Aim for 4 to 10 items.
-->

- D1: <something a user can do, and what they see when it works>
- D2: <something a user can do, and what they see when it works>
- D3: <something a user can do, and what they see when it works>

## Rules nobody breaks

<!--
Things that must NEVER happen, even by accident. Number them R1, R2 ...
Good: "- R1: A person can vote only once per poll; a second vote with the same name is refused."
Bad:  "- R1: Be secure."  (too vague to test)
Every review of a card that names a rule must show the line that enforces it. Rules in risky
areas also get an attacker and a security review. Write "None." in place of the lines if nothing applies.
-->

- R1: <something that must never happen>
- R2: <something that must never happen>

## System design

<!--
Optional but helpful. Describe the parts (pages, server, data store) and how data moves.
If you have a design page or diagram, put the file in the spec/ folder and point to it here,
for example: "See spec/system-design.html. Build the parts in the 'Prototype' box only."
Write "None. Pick a simple design." if you have nothing.
-->

<The main parts and how they talk to each other, or a pointer to a file in spec/>

## Stack

<!--
Languages, frameworks or tools you want. "pick for me" lets the planner choose
(it picks Node.js 20+ with as few packages as possible).
-->

pick for me

## Out of scope

<!-- What the prototype must NOT include. This keeps it small. -->

- <Something we will not build this time>

## Risky areas

<!--
Parts where a mistake would hurt: personal data, access control, anything with money,
files on disk, outside services. These get stronger checks. Write "None." if nothing.
-->

- <A risky part and why it is risky>

## Budget and limits

<!-- Change these if you want. They are limits, not targets. -->

- At most 40 cards (small pieces of work).
- At most 8 hours of build time. Then the factory stops and asks whether to go on.
- The full test suite runs in under 60 seconds.
- No real outside services: use fakes or stubs.
- Never deploy anywhere. It runs on this Mac only.

## Notes for the builders

<!-- Anything else: naming, look and feel, sample data, known traps. Write "None." if nothing. -->

<Anything else the builders should know>
