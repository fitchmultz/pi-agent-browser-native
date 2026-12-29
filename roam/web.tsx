import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { PublicIcon, thingPage } from "@earendil-works/pi-roam/v1/web";
import { toolCard } from "@earendil-works/pi-roam/v1/web/transcript";
import { AgentBrowserKind, FIELDS, messages } from "./contract.ts";
import { BrowserMake, BrowserSettings } from "./settings.tsx";
import { browserCard, searchCard } from "./tool-cards.tsx";

export default defineFacet((_host, self) => {
	thingPage(self, AgentBrowserKind, {
		title: messages.message("kindTitle"),
		icon: PublicIcon,
		views: [],
		configuration: true,
		make: { component: BrowserMake },
		settings: { component: BrowserSettings, read: FIELDS },
		hiddenLine: messages.message("hiddenLine"),
	});
	toolCard(self, "agent_browser", browserCard);
	toolCard(self, "agent_browser_web_search", searchCard);
	self.contribute(Translations, messages.translations);
});
