// Settings for the live site. README.md says how to fill them in before the launch.
window.NEIL_CONFIG = {
  // The waitlist's Google Apps Script web app URL, ending in /exec (waitlist/README.md).
  // Empty: the form runs in preview mode and sends nothing.
  waitlistEndpoint: "https://script.google.com/macros/s/AKfycbzXF9gOewR2H_tCNJnXyBs3oHkHbzVyRYGMWRhihy5y3a6q_EJHuSzWVklk3MNUVC-Z/exec",

  // The contact address, for the privacy notice and the form's error messages, in two halves
  // that contact.js joins in the page. Bots collect whole addresses from a site's files, and
  // this one is whole in none of them. Empty: no address is shown.
  contactUser: "neil.robot.project",
  contactDomain: "gmail.com",

  // Umami Cloud's ID for this website (in Umami: Settings, Websites, Edit), which looks like
  // "94db1cb1-74f4-4a40-ad6c-962362670409". Empty: no analytics, and check_site.py --strict
  // refuses to deploy, because the privacy notice says that visits are counted.
  umamiWebsiteId: "bbd1a242-41f6-428e-918f-a5f867d15004"
};
