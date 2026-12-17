export function cardLink(config, url) {
  return {
    type: 'open_url',
    default_url: url,
    pc_url: `https://applink.feishu.cn/client/web_app/open?${new URLSearchParams({
      appId: config.appId,
      mode: 'appCenter',
      reload: 'true',
      lk_target_url: url,
    })}`,
  };
}

export function buildInfoCard(config, title, subtitle, details, buttonText, url, template = 'blue') {
  const header = {
    title: { tag: 'plain_text', content: title },
    template,
  };
  if (subtitle) {
    header.subtitle = { tag: 'plain_text', content: subtitle };
  }
  const elements = [
    { tag: 'div', text: { tag: 'plain_text', content: details } },
  ];
  if (buttonText && url) {
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: buttonText },
      type: 'primary_filled',
      width: 'fill',
      size: 'large',
      behaviors: [cardLink(config, url)],
    });
  }
  return {
    schema: '2.0',
    config: {
      width_mode: 'compact',
      enable_forward: false,
      update_multi: true,
      summary: { content: subtitle ? `${title} · ${subtitle}` : title },
    },
    header,
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '12px',
      elements,
    },
  };
}
