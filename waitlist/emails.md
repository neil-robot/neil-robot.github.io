# Waitlist emails

Plain text, from a person, about once a month. The script adds the footer (why the person gets the email, and the unsubscribe link) to every email.

Before sending one, check it against the private plan's list of what can't be public yet.

## Welcome (sent by the script)

Code.gs writes it (`welcomeBody_`); edit it there.

> **Subject:** You're on the Neil course waitlist
>
> Hello,
>
> Thanks for joining the waitlist for the Neil course. We'll write about once a month: when the pilot opens, the syllabus, and pricing once it's set.
>
> If you'd like to tell us what you teach, reply to this email. It helps us build the right course.
>
> In the meantime, the robot, the code and the data are free:
> https://neil-robot.github.io
>
> The Neil Robot team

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
