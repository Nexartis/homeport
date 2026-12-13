// SPDX-FileCopyrightText: 2026 Nexartis, LLC
// SPDX-License-Identifier: Apache-2.0

(() => {
	const tabs = document.querySelectorAll('[data-tab]');
	const panels = document.querySelectorAll('[data-panel]');

	tabs.forEach((tab) => {
		tab.addEventListener('click', () => {
			const target = tab.getAttribute('data-tab');
			tabs.forEach((btn) => {
				const active = btn === tab;
				btn.classList.toggle('is-active', active);
				btn.setAttribute('aria-selected', String(active));
			});
			panels.forEach((panel) => {
				const match = panel.getAttribute('data-panel') === target;
				panel.classList.toggle('is-active', match);
				panel.hidden = !match;
			});
		});
	});

	document.querySelectorAll('[data-copy-target]').forEach((btn) => {
		btn.addEventListener('click', async () => {
			const id = btn.getAttribute('data-copy-target');
			const el = id ? document.getElementById(id) : null;
			if (!el) return;
			try {
				await navigator.clipboard.writeText(el.textContent?.trim() || '');
				const prev = btn.textContent;
				btn.textContent = 'Copied';
				setTimeout(() => {
					btn.textContent = prev || 'Copy';
				}, 1500);
			} catch {
				// Ignore clipboard errors in restricted environments
			}
		});
	});

	const modal = document.getElementById('lightbox');
	const modalImg = document.getElementById('lightbox-img');
	const modalCap = document.getElementById('lightbox-caption');

	const closeModal = () => {
		if (!modal) return;
		modal.hidden = true;
		if (modalImg) modalImg.removeAttribute('src');
	};

	const ALLOWED_LIGHTBOX_SRCS = new Map([
		['./assets/homeport-cubicube-header.webp', './assets/homeport-cubicube-header.webp']
	]);

	document.querySelectorAll('[data-lightbox-src]').forEach((trigger) => {
		trigger.addEventListener('click', () => {
			if (!modal || !modalImg) return;
			const safeSrc = ALLOWED_LIGHTBOX_SRCS.get(trigger.getAttribute('data-lightbox-src') || '');
			if (!safeSrc) return;
			modalImg.src = safeSrc;
			const alt = trigger.getAttribute('data-lightbox-alt') || '';
			modalImg.alt = alt;
			if (modalCap) modalCap.textContent = alt;
			modal.hidden = false;
		});
	});

	document.querySelectorAll('[data-lightbox-close]').forEach((el) => {
		el.addEventListener('click', closeModal);
	});

	window.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') closeModal();
	});
})();
