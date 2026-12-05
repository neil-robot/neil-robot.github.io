# Waitlist emails

Plain text, from a person ("Michael from Neil Robot"), about once a month. The script ends every update with a footer: why the person gets it, and the unsubscribe link. The welcome has one line with the link instead.

Before sending one, check it against the private plan's list of what can't be public yet.

## Welcome (sent by the script)

Code.gs writes it (`welcomeBody_`); edit it there. The first version came from "Neil Robot", spoke of pricing and free code, and ended with a newsletter footer, and Gmail put it under Promotions. This one reads as a note from a person, and asks a question, because people who reply see the later emails more often under Primary.

> **From:** Michael from Neil Robot
> **Subject:** Thanks for joining the Neil course waitlist
>
> Hi,
>
> Thanks for signing up. I'll write when the pilot of the Neil course opens and when the syllabus is ready, about once a month at most.
>
> One question, if you have a minute: what do you teach, and to whom? Just reply to this email. Your answer helps shape the course.
>
> Michael Navat
> Neil Robot, https://neil-robot.github.io
>
> Didn't sign up, or changed your mind? This link takes you off the list: https://neil-robot.github.io/unsubscribe.html#…

## First update: after the launch (TBC: send in the week of 2027-01-18)

Paste it into the `Updates` sheet: id `2027-01`, the subject, and the body.

**Subject:** Neil is open source

**Body:**

```
Hi {name},

Neil went public on January 12. Everything is free on the site:
https://neil-robot.github.io

- The parts list and the wiring.
- neil-mcp, which lets an LLM agent drive Neil, and neil-vla, which trains a VLA from your demonstrations.
- The cup-lifting dataset and the trained model, on Hugging Face.

About the course: we're writing the syllabus now, and pilot classes start in the spring. If you'd like to try a module with your students, reply to this email.

If you said you're open to a call, we'll write to you this month to find a time.

Thanks,
The Neil Robot team
```

Check before sending: the dates, the links, and that every repo and asset it names is public.
