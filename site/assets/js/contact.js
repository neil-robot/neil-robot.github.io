/* Neil Robot site: the contact address. config.js keeps it in two halves, so that it is whole
   in none of the site's files, where bots collect addresses. This joins them, and turns each
   element marked data-contact into a link to the address. Without JavaScript, those elements
   keep the address spelled out. */
(function () {
  "use strict";

  var config = window.NEIL_CONFIG || {};
  var address = config.contactUser && config.contactDomain ? config.contactUser + "@" + config.contactDomain : "";
  window.NEIL_CONTACT = address;
  if (!address) return;

  document.querySelectorAll("[data-contact]").forEach(function (el) {
    var link = document.createElement("a");
    link.href = "mailto:" + address;
    link.textContent = address;
    el.textContent = "";
    el.appendChild(link);
  });
})();
