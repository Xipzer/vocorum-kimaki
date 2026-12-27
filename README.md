# Kimaki, with changes for Vocorum

[Kimaki](https://github.com/remorses/kimaki) is written by Tommy D. Rossi (remorses). This package is his Kimaki with changes for [Vocorum](https://github.com/Xipzer/vocorum), which installs and updates it by itself. You do not need to install it by hand.

He does not support this version. Please report its faults to Vocorum: https://github.com/Xipzer/vocorum/issues

What is different:

- The agent's thoughts and tools are shown live in Vocorum, and its queue, jobs, pages and Briefings.
- Interrupt, Queue and Fork for a message to an agent at work, and Resume after a stop.
- Projects, sessions and linked agents across your computers, from the app.
- Every few minutes it asks Claude and ChatGPT what your plans have left, with your own login, and counts what a key has spent. Your hub's owner sees that, with the email of the login and the last four characters of a key. Keys and logins themselves are never sent there. `KIMAKI_PLAN_REPORT=0` in its environment stops it.
- Claude keeps a chat ready for an hour instead of five minutes. Keeping it costs 2x instead of 1.25x of the normal price once, so a short chat with no pause costs a little more, and one with pauses less. A time of your own in OpenCode's settings for Claude stays (`"cache": { "ttl": "5m" }`).
- While an agent sleeps or waits for other agents, it sends the model the chat once more by itself, with a short question of its own, so that it stays ready. Most of that is charged at the lower price for what is kept. It does so with that hour about every 54 minutes, for up to 8 hours, else every 4 minutes, for up to 45 minutes of sleep or 90 of waiting. When the waiting is over and the chat is large (100,000 tokens for an agent that leads others, 500,000 for any other), it has the chat summed up, and the agent goes on from that. All this uses your plan or key. `KIMAKI_KEEP_WARM=0` in its environment stops both.
- No usage statistics go to the makers of Kimaki or Vocorum.

Kimaki is under the MIT licence, and so are the changes. See LICENSE.
