# Browser

Give agents a browser on the machine where they work. They can open pages, fill forms, take screenshots, and search the web with Exa or Brave.

In Settings, choose **Shared signed-in profile** to keep sign-ins between sessions. Use the same profile name you signed in with on that machine. Choose **Fresh isolated session** to start without those sign-ins.

Web search appears when a provider is configured. Turn it on or off with the **Web search** switch, then choose **Auto**, **Exa**, or **Brave** under **Preferred web search provider**. Auto uses the configured preference; choosing Exa or Brave sets a preference that falls back to another configured provider if unavailable.

Install the [agent-browser CLI](https://github.com/vercel-labs/agent-browser) and a browser on each machine you use. Install the plugin from the [complete package](https://github.com/fitchmultz/pi-agent-browser-native#install-and-start) so the worker has its browser runtime.
