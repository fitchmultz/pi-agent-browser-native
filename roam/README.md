# Browser

Give agents a browser on the machine where they work. They can open pages, fill forms, take screenshots, and search the web with Exa or Brave.

In Settings, choose **Reuse a saved profile** to stay signed in between sessions on the same computer. Enter the profile name you used to sign in. Choose **Start fresh each session** to use a separate browser without saved sign-ins.

Turn **Web search** on or off in Settings, then choose **Auto**, **Exa**, or **Brave** under **Search provider**. Auto uses the search settings on the computer running the session. If you choose a provider that isn’t set up there, search uses another one if available.

Install the [agent-browser CLI](https://github.com/vercel-labs/agent-browser) and a browser on each machine you use. Install the plugin from the [complete package](https://github.com/fitchmultz/pi-agent-browser-native#install-and-start) so the worker has its browser runtime.
