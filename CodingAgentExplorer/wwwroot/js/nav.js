// Shared top navigation for the dashboard pages. Each page has a placeholder
//     <nav class="toolbar" data-nav="inspector"></nav>
// followed directly by a plain (not deferred, not module) script tag for this file.
// The script runs while the page is parsed, so the bar is in place before the first paint.
// data-nav names the current page: that item is shown as text instead of a link.
// Leave data-nav empty on pages that are not in the bar (the Request Inspector).
(function () {
    const pages = [
        { id: "home", href: "/", label: "Home" },
        { id: "inspector", href: "/inspector/index.html", label: "Inspector" },
        { id: "conversation", href: "/conversation/index.html", label: "Conversation" },
        { id: "timeline", href: "/timeline/index.html", label: "Agent Timeline" },
        { id: "context", href: "/context/index.html", label: "Context" },
        { id: "cost", href: "/cost/index.html", label: "Cost" },
        { id: "models", href: "/models/index.html", label: "Models" },
        { id: "token-lab", href: "/token-lab/index.html", label: "Token lab" },
        { id: "mcp", href: "/mcp/index.html", label: "MCP Observer" },
        { id: "settings", href: "/settings/index.html", label: "Settings" },
    ];

    function render(nav) {
        const current = nav.dataset.nav || "";
        nav.replaceChildren();
        pages.forEach((page, i) => {
            if (i > 0) {
                const sep = document.createElement("span");
                sep.className = "toolbar-sep";
                sep.textContent = "|";
                nav.append(sep);
            }
            let item;
            if (page.id === current) {
                item = document.createElement("span");
                item.className = "toolbar-active";
            } else {
                item = document.createElement("a");
                item.className = "toolbar-link";
                item.href = page.href;
            }
            item.textContent = page.label;
            nav.append(item);
        });
    }

    document.querySelectorAll("nav.toolbar[data-nav]").forEach(render);
})();
