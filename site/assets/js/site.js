/* Neil Robot site: the videos, the educators' waitlist form and the BibTeX copy button.
   No dependencies. Settings come from config.js. */
(function () {
  "use strict";

  var config = window.NEIL_CONFIG || {};

  /* ------------------------------------------------------------------ media */

  // Videos play muted and loop while they are on screen, like GIFs. They stay still for
  // people who ask for reduced motion or save data; the button plays them on request.
  function motionAllowed() {
    var reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    var saveData = navigator.connection && navigator.connection.saveData;
    return !reduce && !saveData;
  }

  // A slot shows a spinner while it waits for its picture, and while its video should play but
  // waits for data. The CSS shows it only after a moment, so a quick load never flashes it.
  function setLoading(slot, on) {
    slot.classList.toggle("is-loading", on && !slot.classList.contains("is-missing"));
  }

  // A slot whose file is missing shows its placeholder: the file it needs.
  function markMissing(slot) {
    slot.classList.add("is-missing");
    slot.classList.remove("is-loading");
    slot.querySelectorAll("video, img").forEach(function (el) { el.hidden = true; });
  }

  function setupImage(slot, img) {
    if (img.complete) {
      if (img.naturalWidth === 0) markMissing(slot);
      return;
    }
    setLoading(slot, true);
    img.addEventListener("load", function () { setLoading(slot, false); });
    img.addEventListener("error", function () { markMissing(slot); });
  }

  function setupVideo(slot, video) {
    var toggle = slot.querySelector(".media__toggle");
    var sound = slot.querySelector(".media__sound");
    var pausedByUser = false;
    var pictured = !video.getAttribute("poster");  // whether its poster, or a frame, is on screen

    function play() {
      if (slot.classList.contains("is-missing")) return;
      var started = video.play();
      if (started && started.catch) started.catch(function () {});
    }

    function sync() {
      var playing = !video.paused && !video.ended;
      slot.classList.toggle("is-playing", playing);
      if (toggle) toggle.setAttribute("aria-label", playing ? "Pause video" : "Play video");
      setLoading(slot, !pictured || (playing && video.readyState < video.HAVE_FUTURE_DATA));
    }

    video.addEventListener("play", sync);
    video.addEventListener("pause", sync);
    video.addEventListener("waiting", sync);
    video.addEventListener("playing", function () { pictured = true; sync(); });
    video.addEventListener("error", function () { markMissing(slot); });

    // The poster tells early whether the media exists, before any video is fetched.
    if (video.getAttribute("poster")) {
      var probe = new Image();
      probe.onload = function () { pictured = true; sync(); };
      probe.onerror = function () { markMissing(slot); };
      probe.src = video.poster;
    }

    if (toggle) {
      toggle.addEventListener("click", function () {
        if (video.paused) { pausedByUser = false; play(); }
        else { pausedByUser = true; video.pause(); }
      });
    }

    if (sound && slot.dataset.sound === "on") {
      sound.hidden = false;
      sound.addEventListener("click", function () {
        video.muted = !video.muted;
        sound.setAttribute("aria-pressed", String(!video.muted));
        sound.textContent = video.muted ? "Sound on" : "Sound off";
        if (!video.muted) play();
      });
    }

    sync();
    if (!motionAllowed()) return;

    if ("IntersectionObserver" in window) {
      // A video that waits to be seen starts loading as it comes near, like the 3D model, so that
      // it is ready to play once it is in view. 400 px stays short of the next video down, which
      // would take bandwidth from this one.
      if (video.preload === "none") {
        var near = new IntersectionObserver(function (entries) {
          if (!entries.some(function (entry) { return entry.isIntersecting; })) return;
          near.disconnect();
          video.preload = "auto";
        }, { rootMargin: "400px 0px" });
        near.observe(slot);
      }

      new IntersectionObserver(function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) { if (!pausedByUser) play(); }
          else if (!video.paused) video.pause();
        });
      }, { threshold: 0.35 }).observe(slot);
    } else {
      play();
    }
  }

  document.querySelectorAll(".media").forEach(function (slot) {
    var img = slot.querySelector("img");
    var video = slot.querySelector("video");
    if (img) setupImage(slot, img);
    if (video) setupVideo(slot, video);
  });

  /* ---------------------------------------------------------------- waitlist */

  // Two steps. The email and the consent put the person on the list. The questions after
  // that are optional, and fill in the rest of their row: the server ties the two steps
  // together with a key that the first step returns.

  var MESSAGES = {
    missing: "Fill in your email, then send again.",
    email: "That email address doesn't look complete. Check it and send again.",
    consent: "Tick the box that lets us email you. We need it to tell you about the course.",
    too_fast: "That was quicker than we expected from a person. Wait a few seconds and send again.",
    busy: "The waitlist is getting a lot of sign-ups right now. Try again in an hour.",
    expired: "You're on the list, but this page has been open too long to save your answers. Reload it and join again with the same email: you won't be on the list twice.",
    server: "The waitlist couldn't save your details. Try again in a few minutes."
  };
  var LATER = "Expect about one email a month: the pilot, the syllabus, and pricing once it's set.";

  // The contact address, which contact.js puts together from config.js.
  function contactHint() {
    var address = window.NEIL_CONTACT || "";
    return address ? " You can also write to " + address + "." : "";
  }

  // Sends the form's fields as a form-encoded body: a "simple" request, so the browser
  // sends no preflight, which Apps Script can't answer, and the JSON reply is readable.
  function send(endpoint, form, extra) {
    var data = new FormData(form);
    var params = new URLSearchParams();
    data.forEach(function (value, key) {
      if (key !== "also_has") params.append(key, String(value).trim());
    });
    if (form.querySelector('[name="also_has"]')) params.set("also_has", data.getAll("also_has").join(", "));
    Object.keys(extra).forEach(function (key) { params.set(key, extra[key]); });
    return fetch(endpoint, { method: "POST", body: params }).then(function (response) { return response.json(); });
  }

  function setupWaitlist(join, profile, done) {
    var endpoint = String(config.waitlistEndpoint || "").trim();
    var consentText = document.getElementById("wl-consent-text");
    var openedAt = Date.now();
    var key = "";

    function status(form) {
      var el = form.querySelector(".form__status");
      return function (text, state) {
        el.textContent = text;
        el.setAttribute("data-state", state || "");
      };
    }

    function show(panel) {
      [join, profile, done].forEach(function (el) { el.hidden = el !== panel; });
      panel.focus();
    }

    function finish(title, text) {
      document.getElementById("form-done-title").textContent = title;
      document.getElementById("form-done-text").textContent = text;
      show(done);
    }

    function ask(email, emailed) {
      document.getElementById("profile-sent").textContent = emailed
        ? "We've sent a confirmation to " + email + "."
        : "We'll write to " + email + " about the course.";
      show(profile);
    }

    if (!endpoint) {
      [join, profile].forEach(function (form) { form.querySelector(".form__preview").hidden = false; });
    }

    // Step 1. The browser checks the required fields before this runs.
    var sayJoin = status(join);
    join.addEventListener("submit", function (event) {
      event.preventDefault();
      var email = String(join.elements.email.value || "").trim();
      var submit = join.querySelector('button[type="submit"]');

      // Bots fill in the hidden field. Tell them it worked, and send nothing.
      if (join.elements.website.value) { finish("You're on the waitlist", LATER); return; }
      if (!endpoint) { ask(email, false); return; }

      submit.disabled = true;
      sayJoin("Sending…", "busy");
      send(endpoint, join, {
        consent_text: consentText ? consentText.textContent.trim() : "",
        elapsed_ms: String(Date.now() - openedAt),
        page: location.href.split("#")[0]
      })
        .then(function (result) {
          if (result && result.ok) { sayJoin("", ""); key = result.key || ""; count("waitlist-join"); ask(email, result.emailed); }
          else sayJoin((MESSAGES[result && result.error] || MESSAGES.server) + contactHint(), "error");
        })
        .catch(function () {
          sayJoin("The waitlist didn't answer. Check your connection and send again." + contactHint(), "error");
        })
        .then(function () { submit.disabled = false; });
    });

    // Step 2: optional. Sending it empty is the same as skipping it.
    var sayProfile = status(profile);
    profile.querySelector("[data-skip]").addEventListener("click", function () {
      finish("You're on the waitlist", LATER);
    });
    profile.addEventListener("submit", function (event) {
      event.preventDefault();
      var answered = Array.prototype.some.call(profile.elements, function (el) {
        return el.name && (el.type === "checkbox" ? el.checked : String(el.value).trim());
      });
      var call = profile.elements.call_ok.checked;
      var thanks = function () {
        finish("Thanks for your answers", (call ? "We'll write to find a time for the call. " : "") + LATER);
      };
      if (!answered) { finish("You're on the waitlist", LATER); return; }
      if (!endpoint) { thanks(); return; }

      var submit = profile.querySelector('button[type="submit"]');
      submit.disabled = true;
      sayProfile("Sending…", "busy");
      send(endpoint, profile, { step: "profile", key: key })
        .then(function (result) {
          if (result && result.ok) { sayProfile("", ""); thanks(); }
          else sayProfile((MESSAGES[result && result.error] || MESSAGES.server) + contactHint(), "error");
        })
        .catch(function () {
          sayProfile("The waitlist didn't answer. Check your connection and send again." + contactHint(), "error");
        })
        .then(function () { submit.disabled = false; });
    });
  }

  var join = document.getElementById("waitlist-form");
  var profile = document.getElementById("profile-form");
  var done = document.getElementById("form-done");
  if (join && profile && done) setupWaitlist(join, profile, done);

  /* ------------------------------------------------------------- copy button */

  document.querySelectorAll("[data-copy]").forEach(function (button) {
    var label = button.textContent;
    button.addEventListener("click", function () {
      var source = document.getElementById(button.getAttribute("data-copy"));
      if (!source) return;
      function restore() { setTimeout(function () { button.textContent = label; }, 2500); }
      function selectInstead() {
        var range = document.createRange();
        range.selectNodeContents(source);
        var selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        button.textContent = "Selected: copy it with your keyboard";
        restore();
      }
      if (!navigator.clipboard || !navigator.clipboard.writeText) { selectInstead(); return; }
      navigator.clipboard.writeText(source.textContent).then(function () {
        button.textContent = "Copied";
        restore();
      }, selectInstead);
    });
  });

  /* --------------------------------------------------------------- analytics */

  // Umami counts visits without cookies (privacy.html, "Counting visits"). Off until
  // config.umamiWebsiteId is set, and it counts only on the live site, not on previews.
  if (config.umamiWebsiteId && location.protocol === "https:") {
    var counter = document.createElement("script");
    counter.async = true;
    counter.src = "https://cloud.umami.is/script.js";
    counter.setAttribute("data-website-id", config.umamiWebsiteId);
    counter.setAttribute("data-domains", "neil-robot.github.io");
    document.head.appendChild(counter);
  }

  // Counts an event, such as a sign-up, without any of the person's details. Does nothing
  // while Umami is off or blocked.
  function count(name) {
    if (window.umami && typeof window.umami.track === "function") window.umami.track(name);
  }
})();
