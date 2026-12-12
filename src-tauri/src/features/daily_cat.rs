//! The Home slideshow can load these six public photos, with no arbitrary URLs.

use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

const PHOTO_IDS: [&str; 6] = [
    "3B3hpEDNeHSVKii0",
    "0270ee2e-f2fd-4522-8fef-2d5ee231d187",
    "0Q2ZmTHQ0vC6NsHa",
    "1N2AH31jiY6N9TYc",
    "1DrcyohjhwcNaRIz",
    "1KeQpy7eHqi0SFmc",
];
const MAX_BYTES: u64 = 512 * 1024;
const RETRY_DELAY: Duration = Duration::from_secs(30);

struct CachedPhoto {
    image: Option<Vec<u8>>,
    last_failure: Option<Instant>,
}

static PHOTOS: [Mutex<CachedPhoto>; PHOTO_IDS.len()] = [const {
    Mutex::new(CachedPhoto {
        image: None,
        last_failure: None,
    })
}; PHOTO_IDS.len()];

pub fn load(index: usize) -> Result<Vec<u8>, &'static str> {
    let entry = PHOTOS.get(index).ok_or("Unknown cat photo")?;
    let mut entry = entry.try_lock().map_err(|_| "Photo already loading")?;
    if let Some(image) = &entry.image {
        return Ok(image.clone());
    }
    if entry
        .last_failure
        .is_some_and(|failure| failure.elapsed() < RETRY_DELAY)
    {
        return Err("Photo unavailable");
    }
    match download(PHOTO_IDS[index]) {
        Ok(image) => {
            entry.image = Some(image.clone());
            Ok(image)
        }
        Err(message) => {
            entry.last_failure = Some(Instant::now());
            Err(message)
        }
    }
}

fn download(id: &str) -> Result<Vec<u8>, &'static str> {
    let agent = ureq::Agent::config_builder()
        .tls_config(
            ureq::tls::TlsConfig::builder()
                .provider(ureq::tls::TlsProvider::NativeTls)
                .build(),
        )
        .timeout_global(Some(Duration::from_secs(5)))
        .max_redirects(0)
        .build()
        .new_agent();
    let mut response = agent
        .get(format!("https://cataas.com/cat/{id}?width=640&height=420"))
        .header("Accept", "image/jpeg")
        .call()
        .map_err(|_| "Photo unavailable")?;
    if !response.status().is_success() || response.body().mime_type() != Some("image/jpeg") {
        return Err("Invalid cat photo");
    }
    let bytes = response
        .body_mut()
        .with_config()
        .limit(MAX_BYTES)
        .read_to_vec()
        .map_err(|_| "Photo unavailable")?;
    if !bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Err("Invalid cat photo");
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    #[test]
    fn rejects_an_unknown_photo_before_any_request() {
        assert_eq!(super::load(usize::MAX), Err("Unknown cat photo"));
    }
}
