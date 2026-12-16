// Account-wide email and receipt branding is managed separately in Stripe's Dashboard.
export function checkoutBrand(origin) {
  return {
    display_name: 'Patrick Fanella',
    background_color: '#10131E',
    button_color: '#7EA4FF',
    font_family: 'inter',
    border_style: 'rectangular',
    icon: { type: 'url', url: origin + '/admin/brand-icon.png' },
    logo: { type: 'url', url: origin + '/admin/brand-navy.png' },
  }
}
