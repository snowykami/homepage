import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { siteConfig, type CtaLink } from '../config/site';
import { localizedFrom, type LocalizedText } from '../i18n';
import {
	resolveSocialLinks,
	type RawOwnerLink,
	type ResolvedSocialLink,
} from './social-icons';

interface NeoBlogSiteInfoResponse {
	status?: number;
	data?: {
		site_info?: {
			about_background?: string;
			base_url?: string;
			owner?: {
				name?: string;
				avatar?: string;
				description?: string;
				links?: RawOwnerLink[];
			};
		};
	};
}

export interface ResolvedProfile {
	name: string;
	avatar: string;
	banner: string;
	bannerWidth: number;
	bannerHeight: number;
	bannerBgDataUri: string;
	title: LocalizedText;
	description: LocalizedText;
	role: LocalizedText;
	ctaLinks: CtaLink[];
	socialLinks: ResolvedSocialLink[];
	source: 'neo-blog-api' | 'fallback';
}

let cachedProfilePromise: Promise<ResolvedProfile> | null = null;

function shortDigest(buf: Buffer): string {
	return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
}

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function fetchBufferWithFallback(url: string, fallbackPath: string): Promise<Buffer> {
	if (url) {
		try {
			const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
			if (res.ok) {
				return Buffer.from(await res.arrayBuffer());
			}
		} catch {
			// Fall back to local asset
		}
	}
	return fs.readFile(fallbackPath);
}

async function syncHashedAsset(
	prefix: string,
	filename: string,
	encodeFn: () => Promise<Buffer>,
): Promise<Buffer> {
	const root = process.cwd();
	const publicAssetsDir = path.resolve(root, 'public/assets');
	await fs.mkdir(publicAssetsDir, { recursive: true });

	const publicFilePath = path.join(publicAssetsDir, filename);
	let data: Buffer;

	if (await fileExists(publicFilePath)) {
		data = await fs.readFile(publicFilePath);
	} else {
		data = await encodeFn();
		const existing = await fs.readdir(publicAssetsDir);
		await Promise.all(
			existing
				.filter((name) => name.startsWith(`${prefix}.`) && name !== filename)
				.map((stale) => fs.unlink(path.join(publicAssetsDir, stale))),
		);
		await fs.writeFile(publicFilePath, data);
	}

	const distDir = path.resolve(root, 'dist');
	if (await fileExists(distDir)) {
		const distAssetsDir = path.join(distDir, 'assets');
		await fs.mkdir(distAssetsDir, { recursive: true });
		const distExisting = await fs.readdir(distAssetsDir);
		await Promise.all(
			distExisting
				.filter((name) => name.startsWith(`${prefix}.`) && name !== filename)
				.map((stale) => fs.unlink(path.join(distAssetsDir, stale))),
		);
		const distFilePath = path.join(distAssetsDir, filename);
		if (!(await fileExists(distFilePath))) {
			await fs.writeFile(distFilePath, data);
		}
	}

	return data;
}

async function optimizeLocalImages(
	bannerUrl: string,
	avatarUrl: string,
): Promise<{
	banner: string;
	bannerWidth: number;
	bannerHeight: number;
	bannerBgDataUri: string;
	avatar: string;
}> {
	const root = process.cwd();
	const [bannerBuf, avatarBuf] = await Promise.all([
		fetchBufferWithFallback(bannerUrl, path.resolve(root, 'src/assets/fallback-banner.jpg')),
		fetchBufferWithFallback(avatarUrl, path.resolve(root, 'src/assets/fallback-avatar.webp')),
	]);

	const bannerHash = shortDigest(bannerBuf);
	const avatarHash = shortDigest(avatarBuf);
	const bannerFile = `banner.${bannerHash}.webp`;
	const avatarFile = `avatar.${avatarHash}.webp`;

	const [bannerData, bgThumbBuf] = await Promise.all([
		syncHashedAsset('banner', bannerFile, () =>
			sharp(bannerBuf)
				.resize({ width: 760, withoutEnlargement: true })
				.webp({ quality: 70, effort: 6 })
				.toBuffer(),
		),
		// Pre-blur & slightly boost saturation at build time so CSS needs zero runtime GPU blur filter
		sharp(bannerBuf)
			.resize({ width: 320, withoutEnlargement: true })
			.modulate({ saturation: 1.1 })
			.blur(3.5)
			.webp({ quality: 52, effort: 6 })
			.toBuffer(),
		syncHashedAsset('avatar', avatarFile, () =>
			sharp(avatarBuf)
				.resize({ width: 192, height: 192, fit: 'cover' })
				.webp({ quality: 78, effort: 6 })
				.toBuffer(),
		),
	]);

	const bannerMeta = await sharp(bannerData).metadata();

	return {
		banner: `/assets/${bannerFile}`,
		bannerWidth: bannerMeta.width ?? 760,
		bannerHeight: bannerMeta.height ?? 536,
		bannerBgDataUri: `data:image/webp;base64,${bgThumbBuf.toString('base64')}`,
		avatar: `/assets/${avatarFile}`,
	};
}

async function loadNeoBlogProfile(): Promise<ResolvedProfile> {
	let name = siteConfig.name;
	let remoteAvatar = '';
	let remoteBanner = '';
	let baseUrl = 'https://blog.sfkm.me';
	let enDesc = '';
	let rawLinks: RawOwnerLink[] | null = null;
	let source: ResolvedProfile['source'] = 'fallback';

	try {
		const res = await fetch(siteConfig.neoBlogApiUrl, {
			signal: AbortSignal.timeout(4000),
			headers: { Accept: 'application/json' },
		});
		if (res.ok) {
			const json = (await res.json()) as NeoBlogSiteInfoResponse;
			const info = json.data?.site_info;
			const owner = info?.owner;
			if (info && owner) {
				name = owner.name?.trim() || siteConfig.name;
				remoteAvatar = owner.avatar?.trim() || '';
				remoteBanner = info.about_background?.trim() || '';
				baseUrl = info.base_url?.trim() || baseUrl;
				enDesc = owner.description?.trim() || enDesc;
				if (Array.isArray(owner.links)) {
					rawLinks = owner.links;
				}
				source = 'neo-blog-api';
			}
		}
	} catch {
		// Use fallback metadata
	}

	const optimized = await optimizeLocalImages(remoteBanner, remoteAvatar);
	const resolvedFromApi = rawLinks ? resolveSocialLinks(rawLinks, siteConfig.siteUrl) : [];
	const baseSocialLinks =
		resolvedFromApi.length > 0
			? resolvedFromApi
			: resolveSocialLinks(siteConfig.socialLinks, siteConfig.siteUrl);

	const appendResolved = resolveSocialLinks(siteConfig.appendSocialLinks, siteConfig.siteUrl);
	const seenHrefs = new Set(baseSocialLinks.map((item) => item.href.replace(/\/+$/, '').toLowerCase()));
	const socialLinks = [...baseSocialLinks];
	for (const item of appendResolved) {
		const normalized = item.href.replace(/\/+$/, '').toLowerCase();
		if (!seenHrefs.has(normalized)) {
			seenHrefs.add(normalized);
			socialLinks.push(item);
		}
	}

	const ctaLinks: CtaLink[] = [
		{
			id: 'blog',
			label: localizedFrom((m) => m.cta.blog),
			href: baseUrl,
			icon: 'blog',
			external: true,
		},
		siteConfig.ctaLinks[1],
	];

	const role = localizedFrom((m) => m.site.role);
	if (enDesc) {
		role.en = enDesc;
	}

	const description = localizedFrom((m) => m.site.description, { name });
	if (enDesc) {
		description.en = `${name} personal homepage — ${enDesc}`;
	}

	return {
		name,
		avatar: optimized.avatar,
		banner: optimized.banner,
		bannerWidth: optimized.bannerWidth,
		bannerHeight: optimized.bannerHeight,
		bannerBgDataUri: optimized.bannerBgDataUri,
		title: {
			zh: `${name} - ${localizedFrom((m) => m.site.titleSuffix).zh}`,
			en: `${name} - ${localizedFrom((m) => m.site.titleSuffix).en}`,
			ja: `${name} - ${localizedFrom((m) => m.site.titleSuffix).ja}`,
		},
		description,
		role,
		ctaLinks,
		socialLinks,
		source,
	};
}

export function fetchNeoBlogProfile(): Promise<ResolvedProfile> {
	if (!cachedProfilePromise) {
		cachedProfilePromise = loadNeoBlogProfile();
	}
	return cachedProfilePromise;
}
