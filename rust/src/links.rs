fn escaped(t: &str) -> bool {
    t.bytes().rev().take_while(|&x| x == b'\\').count() % 2 == 1
}
fn destination(t: &str) -> bool {
    let t = t.trim_end_matches([' ', '\t']);
    t.strip_suffix('\n')
        .unwrap_or(t)
        .trim_end_matches([' ', '\t'])
        .ends_with("](")
}
fn closer(t: &str, close: u8, open: u8) -> Option<usize> {
    let mut depth = 0;
    let mut iter = t.bytes().enumerate();
    while let Some((i, c)) = iter.next() {
        if c == b'\\' {
            iter.next();
        } else if c == open {
            depth += 1
        } else if c == close {
            if depth == 0 {
                return Some(i);
            }
            depth -= 1
        }
    }
    None
}
fn label(t: &str) -> Option<usize> {
    let mut depth = 0;
    for (i, c) in t.bytes().enumerate() {
        if c == b'[' {
            depth += 1
        }
        if c == b']' {
            if depth > 0 {
                depth -= 1
            } else if matches!(t.as_bytes().get(i + 1), Some(b'(' | b'[')) {
                return Some(i);
            }
        }
    }
    None
}
fn trim(mut t: &str) -> &str {
    let mut parens = 0;
    let mut brackets = 0;
    for c in t.bytes() {
        match c {
            b'(' => parens += 1,
            b')' => parens -= 1,
            b'[' => brackets += 1,
            b']' => brackets -= 1,
            _ => (),
        }
    }
    while let Some(&b) = t.as_bytes().last() {
        match b {
            b')' if parens < 0 => parens += 1,
            b']' if brackets < 0 => brackets += 1,
            b if b"?!.,:*'\"".contains(&b) => (),
            _ => break,
        }
        t = &t[..t.len() - 1];
    }
    t
}

pub fn extract(body: &str) -> Vec<String> {
    let body = body.replace("\r\n", "\n").replace('\r', "\n");
    let mut urls = vec![];
    for run in re!(r"https?://(?:[^\s\u{feff}]|\u{85})+").find_iter(&body) {
        let mut next = Some((run.start(), false));
        while let Some((at, chained)) = next.take() {
            let before = &body[..at];
            let text = &body[at..run.end()];
            let mut url = text;
            let ticks = before.len() - before.trim_end_matches('`').len();
            let wrap = if ticks > 0 && !escaped(&before[..at - ticks]) {
                re!(r"`+").find_iter(url).find(|m| m.len() == ticks)
            } else {
                None
            };
            if let Some(m) = wrap {
                if re!(r#"^[\p{Pe}\p{Pf}\p{Terminal_Punctuation}\p{Quotation_Mark}…]*$"#)
                    .is_match(&url[m.end()..])
                {
                    url = &url[..m.start()]
                }
            } else if destination(before) {
                if let Some(i) = closer(url, b')', b'(') {
                    url = &url[..i]
                }
            } else if let Some(pre) = before.strip_suffix('<')
                && !escaped(pre)
            {
                let find = |b: u8| {
                    if destination(pre) {
                        closer(url, b, 0)
                    } else {
                        url.find(b as char)
                    }
                };
                let end = find(b'>').filter(|&i| find(b'<').is_none_or(|j| j > i));
                if (end.is_some() || chained)
                    && let Some(m) = re!(r"<https?://")
                        .find_iter(url)
                        .find(|m| m.start() >= end.unwrap_or(0) && !escaped(&url[..m.start()]))
                {
                    next = Some((at + m.start() + 1, true))
                }
                if let Some(i) = end {
                    url = &url[..i]
                } else if chained {
                    continue;
                }
            } else {
                if let Some(i) = label(url) {
                    if let Some(m) = re!(r"https?://").find_at(url, i + 2) {
                        next = Some((at + m.start(), false))
                    }
                    url = &url[..i]
                }
                if !before.rsplit('\n').next().unwrap_or_default().contains('`') {
                    url = trim(url)
                }
            }
            if !matches!(url, "http://" | "https://") {
                urls.push(url.to_owned())
            } else if !chained {
                urls.push(text.to_owned())
            }
        }
    }
    urls
}
