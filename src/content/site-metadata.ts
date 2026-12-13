import resume from './resume.json' with { type: 'json' }
import icons from './site-icons.json' with { type: 'json' }
import { NumberWord } from './number-words.mjs'
import { catalog } from './projects.mjs'

export const siteMetadata = {
  name: resume.name,
  origin: resume.website,
  title: 'Patrick Fanella | Freelance Backend & AI Integration Engineer',
  description: `Freelance backend, full-stack and AI integration engineer: Go, Python, TypeScript and PostgreSQL. ${NumberWord(catalog.studied.length)} case studies, projects and rates. Chicago or remote.`,
  socialAlt: 'Patrick Fanella. Software, sound, culture. Ink in Motion identity.',
  lightColor: '#e9eff2',
  darkColor: '#10131e',
}

export function iconHref(path: string) {
  const file = icons.files.find(file => file.path === path)!
  return `${path}?v=${file.sha256.slice(0, 12)}`
}

export interface Breadcrumb { name: string; href: string }
export interface ArticleMetadata { headline: string; image: string }
/** The work a page offers: each service by name, and the hourly range in US dollars. */
export interface ServiceMetadata { name: string; services: string[]; hourly: { min: number; max: number } }
export interface PageSeo { breadcrumbs?: Breadcrumb[]; article?: ArticleMetadata; service?: ServiceMetadata }

const [city, region] = resume.location.split(', ')
// What search engines are told the Person knows: the résumé's skills, plus the AI work that the
// Work with me page describes.
const knowsAbout = [...resume.skills.flatMap(([, list]) => list.split(', ')), 'AI integration', 'Large language models', 'pgvector', 'Model Context Protocol', 'Speech-to-text']

export function structuredMetadata(canonical: string, title: string, description: string, { breadcrumbs = [], article, service }: PageSeo = {}) {
  const home = new URL('/', siteMetadata.origin).href
  const person = `${home}#person`
  const website = `${home}#website`
  const pageId = `${canonical}#webpage`
  const breadcrumbId = `${canonical}#breadcrumbs`
  const articleId = `${canonical}#article`
  const serviceId = `${canonical}#service`
  return {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Person', '@id': person, name: resume.name, url: home,
        jobTitle: resume.headline, sameAs: [resume.github, resume.linkedin], knowsAbout,
        address: { '@type': 'PostalAddress', addressLocality: city, addressRegion: region, addressCountry: 'US' } },
      { '@type': 'WebSite', '@id': website, name: resume.name, url: home,
        inLanguage: 'en-US', publisher: { '@id': person } },
      { '@type': canonical === home ? 'ProfilePage' : 'WebPage', '@id': pageId,
        url: canonical, name: title, description, inLanguage: 'en-US', isPartOf: { '@id': website },
        ...(canonical === home ? { mainEntity: { '@id': person } } : article ? { mainEntity: { '@id': articleId } } : service ? { mainEntity: { '@id': serviceId } } : {}),
        ...(breadcrumbs.length > 1 ? { breadcrumb: { '@id': breadcrumbId } } : {}) },
      ...(breadcrumbs.length > 1 ? [{ '@type': 'BreadcrumbList', '@id': breadcrumbId,
        itemListElement: breadcrumbs.map((item, index) => ({ '@type': 'ListItem', position: index + 1,
          name: item.name, item: new URL(item.href, home).href })) }] : []),
      ...(article ? [{ '@type': 'Article', '@id': articleId, headline: article.headline, description,
        image: new URL(article.image, home).href, inLanguage: 'en-US',
        author: { '@id': person }, publisher: { '@id': person }, mainEntityOfPage: { '@id': pageId } }] : []),
      ...(service ? [{ '@type': 'Service', '@id': serviceId, name: service.name, description, url: canonical,
        serviceType: service.services, provider: { '@id': person },
        offers: { '@type': 'Offer', priceSpecification: { '@type': 'UnitPriceSpecification', priceCurrency: 'USD',
          minPrice: service.hourly.min, maxPrice: service.hourly.max, unitCode: 'HUR', unitText: 'hour' } } }] : []),
    ],
  }
}
