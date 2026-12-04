/* Neil Robot site: the unsubscribe page, which the link at the end of every waitlist email
   opens. The link carries the person's token after the #, so it never reaches a server log or
   the visit counts. The button sends the token to the waitlist's web app (waitlist/Code.gs),
   which marks the person unsubscribed. Mail scanners open links on their own, so nothing
   happens without the click. The request goes without cookies, which keeps it working for
   people signed in to more than one Google account, for whom Google's own pages fail. */
(function () {
  "use strict";

  var config = window.NEIL_CONFIG || {};
  var endpoint = String(config.waitlistEndpoint || "").trim();
  var text = document.getElementById("unsubscribe-text");
  var button = document.getElementById("unsubscribe-button");
  var BY_HAND = " Reply to any of our emails, and we'll take you off the list by hand.";
  var token = "";
  try {
    token = decodeURIComponent(location.hash.slice(1)).trim().slice(0, 64);
  } catch (e) {
    token = "";
  }

  function say(message) { text.textContent = message; }

  if (!token || !endpoint) {
    say("This page works from the unsubscribe link in one of our emails." + BY_HAND);
    return;
  }
  button.hidden = false;

  button.addEventListener("click", function () {
    button.disabled = true;
    say("Unsubscribing…");
    var body = new URLSearchParams();
    body.set("action", "unsubscribe");
    body.set("token", token);
    fetch(endpoint, { method: "POST", body: body, credentials: "omit" })
      .then(function (response) { return response.json(); })
      .then(function (result) {
        if (!result || !result.ok) throw new Error("not saved");
        button.hidden = true;
        say(result.unsubscribed
          ? "You're unsubscribed. You won't get more emails about the Neil course."
          : "This link didn't match anyone on the list." + BY_HAND);
      })
      .catch(function () {
        button.disabled = false;
        say("The waitlist didn't answer. Check your connection and try again." + BY_HAND);
      });
  });
})();
