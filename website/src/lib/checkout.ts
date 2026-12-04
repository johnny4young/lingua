// Updated checkout links to use Polar.sh
export function getCheckoutUrl(plan: string): string {
  switch (plan) {
    case 'monthly': return 'https://polar.sh/monthly-checkout';
    case 'pro': return 'https://polar.sh/pro-checkout';
    case 'team': return 'https://polar.sh/team-checkout';
    default: throw new Error('Invalid plan');
  }
}