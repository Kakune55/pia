export const searchProviders = [
  {
    value: "exa",
    label: "Exa",
    key: "EXA_API_KEY",
    optional: true,
    hint: "可选 API Key，免密钥有免费限额",
  },
  {
    value: "tavily",
    label: "Tavily",
    key: "TAVILY_API_KEY",
    optional: false,
    hint: "需要 API Key",
  },
  {
    value: "brave",
    label: "Brave Search",
    key: "BRAVE_API_KEY",
    optional: false,
    hint: "需要 API Key，首次启用下载官方 MCP",
  },
];
